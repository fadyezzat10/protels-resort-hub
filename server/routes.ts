import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import multer from "multer";
import path from "path";
import fs from "fs";
import { storage } from "./storage";
import { pool, db } from "./db";
import { seedAdmin, seedContent, verifyPassword, hashPassword } from "./auth";
import { insertBlogPostSchema, pageVersions, contactSubmissions, insertContactSubmissionSchema } from "@shared/schema";
import { eq } from "drizzle-orm";
import OpenAI from "openai";
import * as pdfParsePkg from "pdf-parse";
const PDFParse = (pdfParsePkg as any).PDFParse || (pdfParsePkg as any).default?.PDFParse;
import { registerObjectStorageRoutes, ObjectStorageService } from "./replit_integrations/object_storage";
import { isObjectStorageConfigured } from "./replit_integrations/object_storage/objectStorage";
import rateLimit from "express-rate-limit";
import sharp from "sharp";

let _sidecarAvailable: boolean | null = null;
async function isSidecarAvailable(): Promise<boolean> {
  if (_sidecarAvailable !== null) return _sidecarAvailable;
  // Fast env-var check first — if bucket env vars are absent the sidecar
  // definitely isn't needed (e.g. plain VPS without Replit Object Storage).
  if (!isObjectStorageConfigured()) {
    _sidecarAvailable = false;
    console.log("[object-storage] Object Storage env vars absent — using local disk");
    return false;
  }
  // Network probe: the Replit sidecar on port 1106 may still be absent even
  // when env vars are set (e.g. copied vars to a VPS). 400 ms timeout.
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 400);
    await fetch("http://127.0.0.1:1106/credential", { signal: ac.signal });
    clearTimeout(t);
    _sidecarAvailable = true;
  } catch {
    _sidecarAvailable = false;
    console.log("[object-storage] Sidecar not reachable on port 1106 — using local disk storage");
  }
  return _sidecarAvailable;
}

declare module "express-session" {
  interface SessionData {
    userId: number;
    username: string;
    role: string;
  }
}

const requireAuth = (req: Request, res: Response, next: NextFunction) => {
  if (!req.session.userId) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  next();
};

const uploadDir = path.join(process.cwd(), "uploads");
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`;
      cb(null, uniqueName);
    },
  }),
  limits: { fileSize: 100 * 1024 * 1024 },
});

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  const PgStore = connectPgSimple(session);
  app.use(
    session({
      store: new PgStore({ pool, createTableIfMissing: true }),
      secret: process.env.SESSION_SECRET || "protels-cms-secret-key-2024",
      resave: false,
      saveUninitialized: false,
      cookie: {
        secure: false,
        httpOnly: true,
        maxAge: 24 * 60 * 60 * 1000,
      },
    })
  );

  const openaiCheckoutEventLimiter = rateLimit({
    windowMs: 60_000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.post("/api/ads/openai-checkout-started", openaiCheckoutEventLimiter, async (req, res) => {
    const apiKey = process.env.OPENAI_ADS_CONVERSIONS_API_KEY?.trim();
    if (!apiKey) return res.sendStatus(204);

    const eventId = req.body?.id;
    if (typeof eventId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(eventId)) {
      return res.status(400).json({ message: "Invalid event id" });
    }

    let sourceUrl: URL;
    try {
      sourceUrl = new URL(req.body?.source_url);
      const requestOrigin = new URL(req.protocol + "://" + req.get("host")).origin;
      if (sourceUrl.origin !== requestOrigin) {
        return res.status(400).json({ message: "Invalid source URL" });
      }
    } catch {
      return res.status(400).json({ message: "Invalid source URL" });
    }

    try {
      const response = await fetch(
        "https://bzr.openai.com/v1/events?pid=QZyQa3doAFxBNsPUxfPuBM",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            validate_only: false,
            events: [{
              id: eventId,
              type: "checkout_started",
              timestamp_ms: Date.now(),
              source_url: sourceUrl.toString(),
              action_source: "web",
              data: { type: "contents" },
            }],
          }),
        },
      );

      if (!response.ok) {
        console.error("[openai-conversions] Upstream returned status " + response.status);
        return res.status(502).json({ message: "Conversion event delivery failed" });
      }

      return res.sendStatus(204);
    } catch (error) {
      console.error("[openai-conversions] Request failed", error);
      return res.status(502).json({ message: "Conversion event delivery failed" });
    }
  });

  app.use("/uploads", async (req, res, next) => {
    const filePath = path.join(uploadDir, req.path);
    if (fs.existsSync(filePath)) {
      return res.sendFile(filePath);
    }

    try {
      const objService = new ObjectStorageService();
      const fileName = req.path.startsWith("/") ? req.path.slice(1) : req.path;
      const file = await objService.searchPublicObject(fileName);
      if (file) {
        res.set({
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=86400",
        });
        return await objService.downloadObject(file, res, 86400);
      }
    } catch {}

    next();
  });

  Promise.all([seedAdmin(), seedContent()]).catch(err => {
    console.error("Seed error (non-fatal):", err);
  });

  registerObjectStorageRoutes(app);

  // Health
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/robots.txt", (_req, res) => {
    res.set("Content-Type", "text/plain");
    res.set("Cache-Control", "public, max-age=86400");
    res.send(`User-agent: *
Allow: /
Crawl-delay: 1

Disallow: /admin
Disallow: /admin/*
Disallow: /controlpanal
Disallow: /controlpanal/*
Disallow: /api/
Disallow: /uploads/*.png$
Disallow: /uploads/*.jpg$
Disallow: /uploads/*.jpeg$

Sitemap: https://protels.com/sitemap.xml
`);
  });

  // ── Dynamic sitemap index + child sitemaps ───────────────────────
  const HOTEL_SLUGS = ["crystal-beach", "beach-club", "la-plage", "royal-bay"] as const;
  const HOTEL_SECTIONS = ["overview", "accommodation", "dining", "gallery", "facilities", "contact"] as const;

  const HOTEL_IMAGES: Record<string, string> = {
    "crystal-beach": "/images/hotel-crystal-beach-hero.webp",
    "beach-club":    "/images/hotel-beach-club-hero.webp",
    "la-plage":      "/images/hotel-la-plage-hero.webp",
    "royal-bay":     "/images/hotel-royal-bay-hero.webp",
  };

  const BASE = "https://protels.com";

  const urlEntry = (loc: string, changefreq: string, priority: string, lastmod: string, imageUrl?: string) => {
    let entry = `  <url>\n`;
    entry += `    <loc>${BASE}${loc}</loc>\n`;
    entry += `    <lastmod>${lastmod}</lastmod>\n`;
    entry += `    <changefreq>${changefreq}</changefreq>\n`;
    entry += `    <priority>${priority}</priority>\n`;
    if (imageUrl) {
      entry += `    <image:image><image:loc>${BASE}${imageUrl}</image:loc></image:image>\n`;
    }
    entry += `  </url>\n`;
    return entry;
  };

  const urlsetWrap = (inner: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n` +
    inner +
    `</urlset>`;

  // /sitemap-static.xml — 8 static pages + published CMS builder pages
  const buildStaticSitemapXml = async (): Promise<string> => {
    const today = new Date().toISOString().split("T")[0];
    const staticPages = [
      { loc: "/",                changefreq: "monthly", priority: "1.0" },
      { loc: "/hotels",          changefreq: "weekly",  priority: "0.9" },
      { loc: "/blog",            changefreq: "weekly",  priority: "0.8" },
      { loc: "/about",           changefreq: "monthly", priority: "0.6" },
      { loc: "/contact",         changefreq: "monthly", priority: "0.6" },
      { loc: "/gallery",         changefreq: "monthly", priority: "0.6" },
      { loc: "/careers",         changefreq: "monthly", priority: "0.6" },
      { loc: "/company-profile", changefreq: "monthly", priority: "0.6" },
    ];
    let inner = "";
    for (const page of staticPages) {
      inner += urlEntry(page.loc, page.changefreq, page.priority, today);
    }
    const cmsPages = await storage.getPages();
    for (const p of cmsPages.filter(pg => pg.status === "published" && pg.slug)) {
      inner += urlEntry(`/page/${p.slug}`, "monthly", "0.6", today);
    }
    return urlsetWrap(inner);
  };

  // /sitemap-hotels.xml — hotel main pages + section sub-pages
  const buildHotelsSitemapXml = (): string => {
    const today = new Date().toISOString().split("T")[0];
    let inner = "";
    for (const slug of HOTEL_SLUGS) {
      inner += urlEntry(`/hotels/${slug}`, "weekly", "0.9", today, HOTEL_IMAGES[slug]);
      for (const section of HOTEL_SECTIONS) {
        inner += urlEntry(`/hotels/${slug}/${section}`, "weekly", "0.8", today);
      }
    }
    return urlsetWrap(inner);
  };

  // /sitemap-blog.xml — all published blog articles
  const buildBlogSitemapXml = async (): Promise<string> => {
    const today = new Date().toISOString().split("T")[0];
    const publishedPosts = (await storage.getBlogPosts()).filter(p => p.status === "published");
    let inner = "";
    for (const post of publishedPosts) {
      let slug = post.slug
        .replace(/^https?:\/\/[^/]+/, "")
        .replace(/^\/blog\//, "")
        .trim()
        .replace(/\s+/g, "-");
      slug = slug.replace(/[^\x00-\x7F]/g, (ch) => encodeURIComponent(ch));
      const lastmod = post.updatedAt ? new Date(post.updatedAt).toISOString().split("T")[0] : today;
      const imageUrl = post.featuredImage && post.featuredImage.startsWith("/") ? post.featuredImage : undefined;
      inner += urlEntry(`/blog/${slug}`, "weekly", "0.7", lastmod, imageUrl);
    }
    return urlsetWrap(inner);
  };

  // /sitemap.xml — sitemap index pointing to the three child sitemaps
  const buildSitemapXml = (): string => {
    const today = new Date().toISOString().split("T")[0];
    const sitemaps = ["/sitemap-static.xml", "/sitemap-hotels.xml", "/sitemap-blog.xml"];
    let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
    xml += `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
    for (const loc of sitemaps) {
      xml += `  <sitemap>\n    <loc>${BASE}${loc}</loc>\n    <lastmod>${today}</lastmod>\n  </sitemap>\n`;
    }
    xml += `</sitemapindex>`;
    return xml;
  };

  const sitemapHeaders = (res: any) => {
    res.set("Content-Type", "application/xml; charset=utf-8");
    res.set("Cache-Control", "public, max-age=3600");
  };

  // Sitemap index
  app.get("/sitemap.xml", (_req, res) => {
    try {
      sitemapHeaders(res);
      res.send(buildSitemapXml());
    } catch (e: any) {
      console.error("sitemap.xml error:", e);
      res.status(500).send("Error generating sitemap");
    }
  });

  // Child sitemap: static pages + CMS pages
  app.get("/sitemap-static.xml", async (_req, res) => {
    try {
      const xml = await buildStaticSitemapXml();
      sitemapHeaders(res);
      res.send(xml);
    } catch (e: any) {
      console.error("sitemap-static.xml error:", e);
      res.status(500).send("Error generating sitemap");
    }
  });

  // Child sitemap: hotel pages
  app.get("/sitemap-hotels.xml", (_req, res) => {
    try {
      sitemapHeaders(res);
      res.send(buildHotelsSitemapXml());
    } catch (e: any) {
      console.error("sitemap-hotels.xml error:", e);
      res.status(500).send("Error generating sitemap");
    }
  });

  // Child sitemap: blog articles
  app.get("/sitemap-blog.xml", async (_req, res) => {
    try {
      const xml = await buildBlogSitemapXml();
      sitemapHeaders(res);
      res.send(xml);
    } catch (e: any) {
      console.error("sitemap-blog.xml error:", e);
      res.status(500).send("Error generating sitemap");
    }
  });

  app.post("/api/admin/regenerate-sitemap", requireAuth, async (req, res) => {
    if (req.session.role !== "super_admin" && req.session.role !== "admin") {
      return res.status(403).json({ message: "Forbidden" });
    }
    try {
      const [staticXml, hotelsXml, blogXml] = await Promise.all([
        buildStaticSitemapXml(),
        Promise.resolve(buildHotelsSitemapXml()),
        buildBlogSitemapXml(),
      ]);
      const indexXml = buildSitemapXml();

      const files: Record<string, string> = {
        "sitemap.xml":        indexXml,
        "sitemap-static.xml": staticXml,
        "sitemap-hotels.xml": hotelsXml,
        "sitemap-blog.xml":   blogXml,
      };

      const written: string[] = [];
      for (const [name, xml] of Object.entries(files)) {
        const srcPath = path.resolve("client/public", name);
        fs.writeFileSync(srcPath, xml, "utf-8");
        written.push(srcPath);
        const distPath = path.resolve(__dirname, "public", name);
        if (fs.existsSync(path.dirname(distPath))) {
          fs.writeFileSync(distPath, xml, "utf-8");
          written.push(distPath);
        }
      }

      const urlCount =
        (staticXml.match(/<url>/g) || []).length +
        (hotelsXml.match(/<url>/g) || []).length +
        (blogXml.match(/<url>/g) || []).length;

      res.json({ ok: true, urls: urlCount, sitemaps: Object.keys(files), written });
    } catch (e: any) {
      console.error("regenerate-sitemap error:", e);
      res.status(500).json({ message: e.message || "Failed to regenerate sitemap" });
    }
  });

  app.get("/sitemap_index.xml", (_req, res) => {
    sitemapHeaders(res);
    res.send(buildSitemapXml());
  });

  // ──────── RATE LIMITING ────────
  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many requests, please try again later." },
  });
  app.use("/api/", apiLimiter);

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many login attempts, please try again in 15 minutes." },
  });

  const chatLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many requests. Please wait a moment." },
  });

  // ──────── AUTH ────────
  app.post("/api/auth/login", authLimiter, async (req, res) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) return res.status(400).json({ message: "Username and password required" });
      const user = await storage.getUserByUsername(username);
      if (!user) return res.status(401).json({ message: "Invalid credentials" });
      const valid = await verifyPassword(password, user.password);
      if (!valid) return res.status(401).json({ message: "Invalid credentials" });
      req.session.userId = user.id;
      req.session.username = user.username;
      req.session.role = user.role;
      res.json({ id: user.id, username: user.username, role: user.role });
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.post("/api/auth/logout", (req, res) => {
    req.session.destroy(() => res.json({ ok: true }));
  });

  app.get("/api/auth/me", (req, res) => {
    if (!req.session.userId) return res.status(401).json({ message: "Not authenticated" });
    res.json({ id: req.session.userId, username: req.session.username, role: req.session.role });
  });

  // ──────── USERS (admin) ────────
  app.get("/api/cms/users", requireAuth, async (req, res) => {
    if (req.session.role !== "super_admin") return res.status(403).json({ message: "Forbidden" });
    const all = await storage.getUsers();
    res.json(all.map(u => ({ id: u.id, username: u.username, role: u.role, createdAt: u.createdAt })));
  });

  app.post("/api/cms/users", requireAuth, async (req, res) => {
    if (req.session.role !== "super_admin") return res.status(403).json({ message: "Forbidden" });
    try {
      const { username, password, role } = req.body;
      if (!username || !password) return res.status(400).json({ message: "Username and password required" });
      const hashed = await hashPassword(password);
      const user = await storage.createUser({ username, password: hashed, role: role || "admin" });
      res.json({ id: user.id, username: user.username, role: user.role });
    } catch (e: any) {
      res.status(400).json({ message: e.message });
    }
  });

  app.patch("/api/cms/users/:id", requireAuth, async (req, res) => {
    if (req.session.role !== "super_admin") return res.status(403).json({ message: "Forbidden" });
    try {
      const id = Number(req.params.id);
      const { username, password, role } = req.body;
      const updateData: any = {};
      if (username) updateData.username = username;
      if (password) updateData.password = await hashPassword(password);
      if (role) updateData.role = role;
      const user = await storage.updateUser(id, updateData);
      if (!user) return res.status(404).json({ message: "User not found" });
      res.json({ id: user.id, username: user.username, role: user.role });
    } catch (e: any) {
      res.status(400).json({ message: e.message });
    }
  });

  app.delete("/api/cms/users/:id", requireAuth, async (req, res) => {
    if (req.session.role !== "super_admin") return res.status(403).json({ message: "Forbidden" });
    const id = Number(req.params.id);
    if (id === req.session.userId) return res.status(400).json({ message: "Cannot delete yourself" });
    await storage.deleteUser(id);
    res.json({ ok: true });
  });

  // ──────── PAGES ────────
  app.get("/api/cms/pages", requireAuth, async (_req, res) => {
    res.json(await storage.getPages());
  });

  app.get("/api/cms/pages/:id", requireAuth, async (req, res) => {
    const page = await storage.getPage(Number(req.params.id));
    if (!page) return res.status(404).json({ message: "Not found" });
    res.json(page);
  });

  app.post("/api/cms/pages", requireAuth, async (req, res) => {
    try {
      const page = await storage.createPage(req.body);
      res.json(page);
    } catch (e: any) {
      res.status(400).json({ message: e.message });
    }
  });

  app.patch("/api/cms/pages/:id", requireAuth, async (req, res) => {
    const page = await storage.updatePage(Number(req.params.id), req.body);
    if (!page) return res.status(404).json({ message: "Not found" });
    res.json(page);
  });

  app.delete("/api/cms/pages/:id", requireAuth, async (req, res) => {
    await storage.deletePage(Number(req.params.id));
    res.json({ ok: true });
  });

  // ──────── PUBLIC API CACHE ────────
  const publicApiCache = new Map<string, { data: any; time: number }>();
  const PUBLIC_CACHE_TTL = 60 * 1000;

  function getCached(key: string) {
    const entry = publicApiCache.get(key);
    if (entry && Date.now() - entry.time < PUBLIC_CACHE_TTL) return entry.data;
    return null;
  }

  function setCache(key: string, data: any) {
    publicApiCache.set(key, { data, time: Date.now() });
  }

  function clearHotelCache(slug?: string) {
    publicApiCache.delete("hotels-light");
    publicApiCache.delete("hotels-full");
    if (slug) publicApiCache.delete(`hotel-${slug}`);
  }

  // ──────── HOTELS ────────
  app.get("/api/cms/hotels", requireAuth, async (_req, res) => {
    res.json(await storage.getHotels());
  });

  app.get("/api/cms/hotels/:id", requireAuth, async (req, res) => {
    const hotel = await storage.getHotel(Number(req.params.id));
    if (!hotel) return res.status(404).json({ message: "Not found" });
    res.json(hotel);
  });

  app.post("/api/cms/hotels", requireAuth, async (req, res) => {
    try {
      const hotel = await storage.createHotel(req.body);
      res.json(hotel);
    } catch (e: any) {
      res.status(400).json({ message: e.message });
    }
  });

  app.patch("/api/cms/hotels/:id", requireAuth, async (req, res) => {
    try {
      const hotel = await storage.updateHotel(Number(req.params.id), req.body);
      if (!hotel) return res.status(404).json({ message: "Not found" });
      // Explicitly save tripAdvisorRank via raw SQL to ensure it's not dropped by ORM
      if (req.body.tripAdvisorRank !== undefined) {
        await pool.query(
          "UPDATE hotels SET tripadvisor_rank = $1 WHERE id = $2",
          [req.body.tripAdvisorRank || null, hotel.id]
        );
      }
      clearHotelCache(hotel.slug);
      res.json({ ...hotel, tripAdvisorRank: req.body.tripAdvisorRank ?? hotel.tripAdvisorRank });
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.delete("/api/cms/hotels/:id", requireAuth, async (req, res) => {
    await storage.deleteHotel(Number(req.params.id));
    res.json({ ok: true });
  });

  // ──────── MEDIA ────────
  app.get("/api/cms/media", requireAuth, async (_req, res) => {
    res.json(await storage.getMediaFiles());
  });

  app.post("/api/cms/video-upload-url", requireAuth, async (req, res) => {
    try {
      const { filename, contentType } = req.body;
      if (!filename) return res.status(400).json({ message: "filename required" });

      const objService = new ObjectStorageService();
      const publicPaths = objService.getPublicObjectSearchPaths();
      if (!publicPaths.length) return res.status(503).json({ message: "Object Storage not available on this server" });

      // Guard: sidecar must be reachable (only exists inside Replit containers)
      if (!(await isSidecarAvailable())) {
        return res.status(503).json({ message: "Object Storage sidecar not available on this server — video upload via signed URL is only supported on Replit" });
      }

      const bucketPath = publicPaths[0];
      const safeName = `video-${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(filename)}`;
      const fullPath = `${bucketPath}/${safeName}`;
      const p = fullPath.startsWith("/") ? fullPath : `/${fullPath}`;
      const parts = p.split("/");
      const bucketName = parts[1];
      const objectName = parts.slice(2).join("/");

      const REPLIT_SIDECAR_ENDPOINT = process.env.REPLIT_OBJECT_STORAGE_SIDECAR_HOST || "http://127.0.0.1:1106";
      const signRes = await fetch(
        `${REPLIT_SIDECAR_ENDPOINT}/object-storage/signed-object-url`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bucket_name: bucketName,
            object_name: objectName,
            method: "PUT",
            expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          }),
        }
      );
      if (!signRes.ok) throw new Error(`Failed to sign URL: ${signRes.status}`);
      const { signed_url: uploadUrl } = await signRes.json();

      const serveUrl = `/uploads/${safeName}`;

      res.json({ uploadUrl, serveUrl, filename: safeName });
    } catch (e: any) {
      console.error("[video-upload-url] Error:", e.message);
      res.status(500).json({ message: e.message });
    }
  });

  app.post("/api/cms/media", requireAuth, upload.single("file"), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ message: "No file uploaded" });

      let finalFilename = req.file.filename;
      let finalMimeType = req.file.mimetype;
      let finalSize = req.file.size;
      const localPath = path.join(uploadDir, req.file.filename);

      const isImage = /\.(jpe?g|png|gif|bmp|tiff?)$/i.test(req.file.originalname);
      const isAlreadyWebp = /\.webp$/i.test(req.file.originalname);

      if (isImage && !isAlreadyWebp) {
        try {
          const webpFilename = req.file.filename.replace(/\.[^.]+$/, ".webp");
          const webpPath = path.join(uploadDir, webpFilename);
          await sharp(localPath)
            .resize({ width: 1920, withoutEnlargement: true })
            .webp({ quality: 80 })
            .toFile(webpPath);

          try { fs.unlinkSync(localPath); } catch {}
          finalFilename = webpFilename;
          finalMimeType = "image/webp";
          finalSize = fs.statSync(webpPath).size;
          console.log(`[media] Auto-optimized: ${req.file.originalname} → ${webpFilename} (${Math.round(finalSize / 1024)}KB)`);
        } catch (sharpErr: any) {
          console.warn(`[media] Auto-optimize failed, keeping original: ${sharpErr.message}`);
        }
      }

      let fileUrl = `/uploads/${finalFilename}`;

      const publicPaths = new ObjectStorageService().getPublicObjectSearchPaths();
      if (publicPaths.length > 0 && await isSidecarAvailable()) {
        try {
          const bucketPath = publicPaths[0];
          const { bucketName, objectName } = (() => {
            const fullPath = `${bucketPath}/${finalFilename}`;
            const p = fullPath.startsWith("/") ? fullPath : `/${fullPath}`;
            const parts = p.split("/");
            return { bucketName: parts[1], objectName: parts.slice(2).join("/") };
          })();
          const { objectStorageClient } = await import("./replit_integrations/object_storage/objectStorage");
          const bucket = objectStorageClient.bucket(bucketName);
          const objFile = bucket.file(objectName);
          const finalPath = path.join(uploadDir, finalFilename);
          await new Promise<void>((resolve, reject) => {
            fs.createReadStream(finalPath)
              .pipe(objFile.createWriteStream({ metadata: { contentType: finalMimeType } }))
              .on("finish", () => resolve())
              .on("error", (err: Error) => reject(err));
          });
          console.log(`[media] Uploaded to Object Storage: ${finalFilename}`);
        } catch (objErr: any) {
          console.warn(`[media] Object Storage upload failed, using local: ${objErr.message}`);
        }
      }

      const file = await storage.createMedia({
        filename: finalFilename,
        originalName: req.file.originalname,
        mimeType: finalMimeType,
        size: finalSize,
        url: fileUrl,
        alt: req.body.alt || "",
      });
      res.json(file);
    } catch (e: any) {
      res.status(400).json({ message: e.message });
    }
  });

  app.patch("/api/cms/media/:id", requireAuth, async (req, res) => {
    const file = await storage.updateMedia(Number(req.params.id), req.body);
    if (!file) return res.status(404).json({ message: "Not found" });
    res.json(file);
  });

  app.delete("/api/cms/media/:id", requireAuth, async (req, res) => {
    const file = await storage.getMediaFile(Number(req.params.id));
    if (file) {
      const filePath = path.join(uploadDir, file.filename);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    await storage.deleteMedia(Number(req.params.id));
    res.json({ ok: true });
  });

  // ──────── HERO IMAGE UPLOAD ────────
  app.post("/api/cms/hero-upload", requireAuth, upload.single("file"), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ message: "No file uploaded" });

      const slot = req.body.slot as string;
      if (!slot) return res.status(400).json({ message: "Missing slot parameter" });

      const maxSize = 2 * 1024 * 1024;
      if (req.file.size > maxSize) {
        fs.unlinkSync(path.join(uploadDir, req.file.filename));
        return res.status(400).json({ message: "File size exceeds 2MB limit" });
      }

      const allowed = /\.(jpe?g|png|webp)$/i;
      if (!allowed.test(req.file.originalname)) {
        fs.unlinkSync(path.join(uploadDir, req.file.filename));
        return res.status(400).json({ message: "Only JPG, PNG, and WebP files are allowed" });
      }

      const dimensionMap: Record<string, { w: number; h: number }> = {
        homepage: { w: 1920, h: 1080 },
        room: { w: 1200, h: 800 },
      };
      const dims = slot.startsWith("hotel-") ? { w: 1920, h: 600 } : (dimensionMap[slot] || { w: 1920, h: 1080 });

      const localPath = path.join(uploadDir, req.file.filename);
      const webpFilename = `hero-${slot}-${Date.now()}.webp`;
      const webpPath = path.join(uploadDir, webpFilename);

      await sharp(localPath)
        .resize({ width: dims.w, height: dims.h, fit: "cover", withoutEnlargement: true })
        .webp({ quality: 82 })
        .toFile(webpPath);

      try { fs.unlinkSync(localPath); } catch {}

      const finalSize = fs.statSync(webpPath).size;
      let fileUrl = `/uploads/${webpFilename}`;

      const heroPublicPaths = new ObjectStorageService().getPublicObjectSearchPaths();
      if (heroPublicPaths.length > 0 && await isSidecarAvailable()) {
        try {
          const bucketPath = heroPublicPaths[0];
          const fullPath = `${bucketPath}/${webpFilename}`;
          const p = fullPath.startsWith("/") ? fullPath : `/${fullPath}`;
          const parts = p.split("/");
          const bucketName = parts[1];
          const objectName = parts.slice(2).join("/");
          const { objectStorageClient } = await import("./replit_integrations/object_storage/objectStorage");
          const bucket = objectStorageClient.bucket(bucketName);
          const objFile = bucket.file(objectName);
          await new Promise<void>((resolve, reject) => {
            fs.createReadStream(webpPath)
              .pipe(objFile.createWriteStream({ metadata: { contentType: "image/webp" } }))
              .on("finish", () => resolve())
              .on("error", (err: Error) => reject(err));
          });
        } catch {}
      }

      if (slot === "homepage") {
        const existing = await storage.getSetting("hero_images");
        const arr: string[] = existing?.value || [];
        arr.unshift(fileUrl);
        await storage.upsertSetting("hero_images", arr.slice(0, 10));
      } else if (slot.startsWith("hotel-")) {
        const hotelSlug = slot.replace(/^hotel-/, "");
        const hotels = await storage.getHotels();
        const hotel = hotels.find((h: any) => h.slug === hotelSlug);
        if (hotel) {
          await storage.updateHotel(hotel.id, { image: fileUrl });
        }
      }

      res.json({
        url: fileUrl,
        filename: webpFilename,
        size: finalSize,
        width: dims.w,
        height: dims.h,
        slot,
      });
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  // ──────── GLOBAL SETTINGS ────────
  app.get("/api/cms/settings", requireAuth, async (_req, res) => {
    res.json(await storage.getSettings());
  });

  app.get("/api/cms/settings/:key", requireAuth, async (req, res) => {
    const setting = await storage.getSetting(req.params.key as string);
    if (!setting) return res.status(404).json({ message: "Not found" });
    res.json(setting);
  });

  app.put("/api/cms/settings/:key", requireAuth, async (req, res) => {
    const setting = await storage.upsertSetting(req.params.key as string, req.body.value);
    res.json(setting);
  });

  // ──────── SEO ────────
  app.get("/api/cms/seo", requireAuth, async (_req, res) => {
    res.json(await storage.getSeoSettings());
  });

  app.put("/api/cms/seo", requireAuth, async (req, res) => {
    const seo = await storage.upsertSeo(req.body);
    res.json(seo);
  });

  app.delete("/api/cms/seo/:id", requireAuth, async (req, res) => {
    await storage.deleteSeo(Number(req.params.id));
    res.json({ ok: true });
  });

  // ──────── BLOG POSTS ────────
  app.get("/api/cms/blog", requireAuth, async (_req, res) => {
    res.json(await storage.getBlogPosts());
  });

  app.get("/api/cms/blog/:id", requireAuth, async (req, res) => {
    const post = await storage.getBlogPost(Number(req.params.id));
    if (!post) return res.status(404).json({ message: "Not found" });
    res.json(post);
  });

  app.post("/api/cms/blog", requireAuth, async (req, res) => {
    try {
      const parsed = insertBlogPostSchema.parse(req.body);
      const post = await storage.createBlogPost(parsed);
      res.json(post);
    } catch (e: any) {
      res.status(400).json({ message: e.message });
    }
  });

  app.patch("/api/cms/blog/:id", requireAuth, async (req, res) => {
    try {
      const parsed = insertBlogPostSchema.partial().parse(req.body);
      const post = await storage.updateBlogPost(Number(req.params.id), parsed);
      if (!post) return res.status(404).json({ message: "Not found" });
      res.json(post);
    } catch (e: any) {
      res.status(400).json({ message: e.message });
    }
  });

  app.delete("/api/cms/blog/:id", requireAuth, async (req, res) => {
    await storage.deleteBlogPost(Number(req.params.id));
    res.json({ ok: true });
  });

  // ──────── COMPANY PROFILE PDF UPLOAD (50MB limit) ────────
  const pdfUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      if (file.mimetype === "application/pdf") {
        cb(null, true);
      } else {
        cb(new Error("Only PDF files are allowed"));
      }
    },
  });

  app.post("/api/cms/company-profile/upload", requireAuth, pdfUpload.single("file"), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ message: "No file uploaded" });

      const sanitizedName = req.file.originalname
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .replace(/_+/g, "_");
      const fileName = `company-profile-${Date.now()}-${sanitizedName}`;
      let serveUrl = `/uploads/${fileName}`;

      const searchPaths = new ObjectStorageService().getPublicObjectSearchPaths();
      if (searchPaths.length > 0 && await isSidecarAvailable()) {
        try {
          const publicPath = searchPaths[0];
          const fullObjectPath = `${publicPath}/${fileName}`;
          const parts = fullObjectPath.split("/").filter(Boolean);
          const bucketName = parts[0];
          const objectName = parts.slice(1).join("/");
          const { objectStorageClient } = await import("./replit_integrations/object_storage/objectStorage");
          const bucket = objectStorageClient.bucket(bucketName);
          const file = bucket.file(objectName);
          await file.save(req.file.buffer, { metadata: { contentType: "application/pdf" } });
          serveUrl = `/public/uploads/${encodeURIComponent(fileName)}`;
          console.log(`[pdf-upload] Uploaded to Object Storage: ${fileName}`);
        } catch (objErr: any) {
          console.warn(`[pdf-upload] Object Storage failed, saving locally: ${objErr.message}`);
          fs.mkdirSync(uploadDir, { recursive: true });
          fs.writeFileSync(path.join(uploadDir, fileName), req.file.buffer);
        }
      } else {
        fs.mkdirSync(uploadDir, { recursive: true });
        fs.writeFileSync(path.join(uploadDir, fileName), req.file.buffer);
        console.log(`[pdf-upload] Saved locally: ${fileName}`);
      }

      await storage.upsertSetting("company_profile_pdf", serveUrl);
      res.json({ url: serveUrl });
    } catch (e: any) {
      console.error("PDF upload error:", e);
      res.status(400).json({ message: e.message });
    }
  });

  // ──────── COMPANY PROFILE FONT UPLOAD (5MB limit) ────────
  const fontUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const allowed = [".ttf", ".woff", ".woff2"];
      const ext = path.extname(file.originalname).toLowerCase();
      if (allowed.includes(ext)) {
        cb(null, true);
      } else {
        cb(new Error("Only .ttf, .woff, .woff2 font files are allowed"));
      }
    },
  });

  app.post("/api/cms/company-profile/upload-font", requireAuth, fontUpload.single("file"), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ message: "No file uploaded" });

      const ext = path.extname(req.file.originalname).toLowerCase();
      const sanitizedName = req.file.originalname
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .replace(/_+/g, "_");
      const fileName = `font-${Date.now()}-${sanitizedName}`;
      const mimeMap: Record<string, string> = {
        ".ttf": "font/ttf",
        ".woff": "font/woff",
        ".woff2": "font/woff2",
      };
      const fontName = req.body.fontName || sanitizedName.replace(/\.[^.]+$/, "").replace(/[-_]/g, " ");
      let serveUrl = `/uploads/${fileName}`;

      const searchPaths = new ObjectStorageService().getPublicObjectSearchPaths();
      if (searchPaths.length > 0 && await isSidecarAvailable()) {
        try {
          const publicPath = searchPaths[0];
          const fullObjectPath = `${publicPath}/fonts/${fileName}`;
          const parts = fullObjectPath.split("/").filter(Boolean);
          const bucketName = parts[0];
          const objectName = parts.slice(1).join("/");
          const { objectStorageClient } = await import("./replit_integrations/object_storage/objectStorage");
          const bucket = objectStorageClient.bucket(bucketName);
          const file = bucket.file(objectName);
          await file.save(req.file.buffer, {
            metadata: { contentType: mimeMap[ext] || "application/octet-stream" },
          });
          serveUrl = `/public/uploads/fonts/${encodeURIComponent(fileName)}`;
          console.log(`[font-upload] Uploaded to Object Storage: ${fileName}`);
        } catch (objErr: any) {
          console.warn(`[font-upload] Object Storage failed, saving locally: ${objErr.message}`);
          fs.mkdirSync(uploadDir, { recursive: true });
          fs.writeFileSync(path.join(uploadDir, fileName), req.file.buffer);
        }
      } else {
        fs.mkdirSync(uploadDir, { recursive: true });
        fs.writeFileSync(path.join(uploadDir, fileName), req.file.buffer);
        console.log(`[font-upload] Saved locally: ${fileName}`);
      }

      await storage.upsertSetting("company_profile_custom_font_url", serveUrl);
      await storage.upsertSetting("company_profile_custom_font_name", fontName);
      await storage.upsertSetting("company_profile_hero_font_family", fontName);

      res.json({ url: serveUrl, fontName });
    } catch (e: any) {
      console.error("Font upload error:", e);
      res.status(400).json({ message: e.message });
    }
  });

  // ──────── SERVE UPLOADED FILES AS STATIC ────────
  app.get("/public/uploads/:filename", async (req, res) => {
    try {
      const objService = new ObjectStorageService();
      const fileName = decodeURIComponent(req.params.filename);
      const file = await objService.searchPublicObject(fileName);
      if (!file) {
        return res.status(404).json({ message: "File not found" });
      }
      res.set({
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET",
        "Access-Control-Allow-Headers": "Range",
        "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
        "Accept-Ranges": "bytes",
      });
      await objService.downloadObject(file, res, 86400);
    } catch (e: any) {
      console.error("Static file serve error:", e);
      res.status(500).json({ message: "Error serving file" });
    }
  });

  app.get("/public/uploads/fonts/:filename", async (req, res) => {
    try {
      const objService = new ObjectStorageService();
      const fileName = decodeURIComponent(req.params.filename);
      const file = await objService.searchPublicObject(`fonts/${fileName}`);
      if (!file) {
        return res.status(404).json({ message: "Font file not found" });
      }
      res.set({
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=31536000, immutable",
      });
      await objService.downloadObject(file, res, 31536000);
    } catch (e: any) {
      console.error("Font file serve error:", e);
      res.status(500).json({ message: "Error serving font file" });
    }
  });

  // ──────── PAGE BUILDER ────────
  app.get("/api/cms/pages/:id/builder", requireAuth, async (req, res) => {
    try {
      const page = await storage.getPage(Number(req.params.id));
      if (!page) return res.status(404).json({ message: "Not found" });

      let builderDraft = page.builderDraft;
      if (!builderDraft || !builderDraft.sections || builderDraft.sections.length === 0) {
        const autoSections: any[] = [];
        const titleEn = page.title?.en || page.slug;
        const titleAr = page.title?.ar || "";
        const contentEn = page.content?.en || "";
        const contentAr = page.content?.ar || "";

        autoSections.push({
          id: "auto_hero_" + page.id,
          type: "hero",
          label: "Hero Section",
          hidden: false,
          content: {
            title: titleEn,
            titleAr: titleAr,
            subtitle: "",
            buttonText: "",
            buttonLink: "",
            backgroundImage: "",
          },
          styles: {
            paddingTop: "120px",
            paddingBottom: "80px",
            backgroundColor: "#0c1c2c",
            backgroundOverlay: 0.3,
            textAlign: "center",
          },
        });

        if (contentEn) {
          autoSections.push({
            id: "auto_text_" + page.id,
            type: "text_block",
            label: "Page Content",
            hidden: false,
            content: {
              heading: titleEn,
              headingAr: titleAr,
              body: contentEn,
              bodyAr: contentAr,
              alignment: "left",
            },
            styles: {
              paddingTop: "60px",
              paddingBottom: "60px",
              backgroundColor: "#ffffff",
            },
          });
        }

        builderDraft = { sections: autoSections };
      }

      res.json({ page, builderDraft });
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.put("/api/cms/pages/:id/builder", requireAuth, async (req, res) => {
    try {
      const { sections } = req.body;
      if (!sections) return res.status(400).json({ message: "sections is required" });
      const page = await storage.updatePage(Number(req.params.id), {
        builderDraft: { sections } as any,
        builderEnabled: true,
      } as any);
      if (!page) return res.status(404).json({ message: "Not found" });
      res.json(page);
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.post("/api/cms/pages/:id/builder/publish", requireAuth, async (req, res) => {
    try {
      const pageId = Number(req.params.id);
      const page = await storage.getPage(pageId);
      if (!page) return res.status(404).json({ message: "Not found" });
      if (!page.builderDraft) return res.status(400).json({ message: "No builder draft to publish" });

      const updatedPage = await storage.updatePage(pageId, {
        builderPublished: page.builderDraft,
        status: "published",
      });

      const existingVersions = await storage.getPageVersions(pageId);
      const nextVersionNumber = existingVersions.length > 0
        ? Math.max(...existingVersions.map(v => v.versionNumber)) + 1
        : 1;

      const version = await storage.createPageVersion({
        pageId,
        versionNumber: nextVersionNumber,
        sections: page.builderDraft.sections || [],
        status: "published",
        createdBy: req.session.username || null,
      });

      res.json({ page: updatedPage, version });
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.get("/api/cms/pages/:id/versions", requireAuth, async (req, res) => {
    try {
      const versions = await storage.getPageVersions(Number(req.params.id));
      res.json(versions);
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.post("/api/cms/pages/:id/versions/:versionId/restore", requireAuth, async (req, res) => {
    try {
      const pageId = Number(req.params.id);
      const versionId = Number(req.params.versionId);

      const [version] = await db.select().from(pageVersions).where(eq(pageVersions.id, versionId));
      if (!version) return res.status(404).json({ message: "Version not found" });

      const page = await storage.updatePage(pageId, {
        builderDraft: { sections: version.sections },
      } as any);
      if (!page) return res.status(404).json({ message: "Page not found" });
      res.json(page);
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  // ──────── PAGE CONTENTS (Live Edit) ────────
  app.get("/api/cms/page-contents", requireAuth, async (_req, res) => {
    try {
      const all = await storage.getAllPageContents();
      res.json(all);
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.get("/api/cms/page-contents/:pagePath", requireAuth, async (req, res) => {
    try {
      const pagePath = Array.isArray(req.params.pagePath) ? req.params.pagePath[0] : req.params.pagePath;
      const contents = await storage.getPageContents(decodeURIComponent(pagePath));
      res.json(contents);
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.put("/api/cms/page-contents", requireAuth, async (req, res) => {
    try {
      const { pagePath, contentKey, contentType, value } = req.body;
      if (!pagePath || !contentKey || value === undefined) {
        return res.status(400).json({ message: "pagePath, contentKey, and value are required" });
      }
      const result = await storage.upsertPageContent(pagePath, contentKey, contentType || "text", value);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.put("/api/cms/page-contents/batch", requireAuth, async (req, res) => {
    try {
      const { items } = req.body;
      if (!Array.isArray(items)) {
        return res.status(400).json({ message: "items array required" });
      }
      const results = [];
      for (const item of items) {
        const result = await storage.upsertPageContent(item.pagePath, item.contentKey, item.contentType || "text", item.value);
        results.push(result);
      }
      res.json(results);
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.delete("/api/cms/page-contents/:id", requireAuth, async (req, res) => {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      await storage.deletePageContent(parseInt(id));
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  // Public page content API (for website rendering)
  app.get("/api/public/page-content/:pagePath", async (req, res) => {
    try {
      const pagePath = Array.isArray(req.params.pagePath) ? req.params.pagePath[0] : req.params.pagePath;
      const contents = await storage.getPageContents(decodeURIComponent(pagePath));
      const result: Record<string, string> = {};
      for (const c of contents) {
        result[c.contentKey] = c.value;
      }
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  // ──────── PUBLIC API (for website consumption) ────────
  app.get("/api/public/pages/:slug/builder", async (req, res) => {
    try {
      const page = await storage.getPageBySlug(req.params.slug);
      if (!page || !page.builderEnabled || !page.builderPublished) {
        return res.status(404).json({ message: "Not found" });
      }
      res.json({ sections: page.builderPublished.sections });
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  app.get("/api/public/pages/:slug", async (req, res) => {
    const page = await storage.getPageBySlug(req.params.slug);
    if (!page || page.status !== "published") return res.status(404).json({ message: "Not found" });
    res.json(page);
  });

  app.get("/api/public/hotels", async (req, res) => {
    const cacheKey = req.query.full === "true" ? "hotels-full" : "hotels-light";
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    const all = await storage.getHotels();
    const published = all.filter(h => h.status === "published");
    if (req.query.full === "true") {
      setCache(cacheKey, published);
      res.json(published);
    } else {
      const light = published.map(h => ({
        id: h.id,
        slug: h.slug,
        name: h.name,
        location: h.location,
        image: h.image,
        description: h.description,
        features: h.features,
        rooms: h.rooms,
        discount: h.discount,
        sortOrder: h.sortOrder,
        bookingLink: h.bookingLink,
        heroVideo: h.heroVideo,
        theme: h.theme,
        phone: h.phone,
        mobile: h.mobile,
        email: h.email,
        emailReservations: h.emailReservations,
        emailSales: h.emailSales,
        mapEmbed: h.mapEmbed,
        mapShareUrl: h.mapShareUrl,
        mapLink: h.mapLink,
        address: h.address,
        ratings: h.ratings,
        tripAdvisorRank: h.tripAdvisorRank,
      }));
      setCache(cacheKey, light);
      res.json(light);
    }
  });

  app.get("/api/public/hotels/:slug", async (req, res) => {
    const cacheKey = `hotel-${req.params.slug}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json(cached);

    const hotel = await storage.getHotelBySlug(req.params.slug);
    if (!hotel || hotel.status !== "published") return res.status(404).json({ message: "Not found" });
    setCache(cacheKey, hotel);
    res.json(hotel);
  });

  app.get("/api/public/settings", async (_req, res) => {
    const settings = await storage.getSettings();
    const result: Record<string, any> = {};
    for (const s of settings) {
      result[s.key] = s.value;
    }
    res.json(result);
  });

  app.get("/api/public/settings/:key", async (req, res) => {
    const setting = await storage.getSetting(req.params.key);
    if (!setting) return res.json(null);
    res.json(setting);
  });

  app.get("/api/public/seo/:path", async (req, res) => {
    const seo = await storage.getSeoByPath(req.params.path);
    if (!seo) return res.json(null);
    res.json(seo);
  });

  app.get("/api/public/media", async (_req, res) => {
    const files = await storage.getMediaFiles();
    res.json(files);
  });

  app.get("/api/public/company-profile", async (_req, res) => {
    const settings = await storage.getSettings();
    const findVal = (key: string) => {
      const s = settings.find((s: any) => s.key === key);
      if (!s) return null;
      const v = s.value;
      if (typeof v === "string") return v;
      return v ?? null;
    };
    const status = findVal("company_profile_status");
    if (status !== "active") {
      return res.status(404).json({ message: "Company profile is not active" });
    }
    res.json({
      pdfUrl: findVal("company_profile_pdf") || null,
      coverImage: findVal("company_profile_cover") || null,
      title: findVal("company_profile_title") || null,
      status: status,
      heroSubtitle: findVal("company_profile_hero_subtitle") || null,
      heroTitleSizeDesktop: findVal("company_profile_hero_title_size_desktop") || null,
      heroTitleSizeMobile: findVal("company_profile_hero_title_size_mobile") || null,
      heroLetterSpacing: findVal("company_profile_hero_letter_spacing") || null,
      heroFontFamily: findVal("company_profile_hero_font_family") || null,
      heroFontWeight: findVal("company_profile_hero_font_weight") || null,
      heroTextTransform: findVal("company_profile_hero_text_transform") || null,
      customFontUrl: findVal("company_profile_custom_font_url") || null,
      customFontName: findVal("company_profile_custom_font_name") || null,
    });
  });

  app.get("/api/public/blog", async (_req, res) => {
    const all = await storage.getBlogPosts();
    res.json(all.filter(p => p.status === "published"));
  });

  app.get("/api/public/blog/:slug", async (req, res) => {
    const post = await storage.getBlogPostBySlug(req.params.slug);
    if (!post || post.status !== "published") return res.status(404).json({ message: "Not found" });
    res.json(post);
  });

  // ──────── CONTACT FORM ────────
  app.post("/api/contact", async (req, res) => {
    try {
      const parsed = insertContactSubmissionSchema.parse(req.body);
      const [submission] = await db
        .insert(contactSubmissions)
        .values({ ...parsed, status: "unread" })
        .returning();
      res.json({ success: true, id: submission.id });
    } catch (e: any) {
      res.status(400).json({ message: e.message });
    }
  });

  app.get("/api/cms/contact-submissions", requireAuth, async (_req, res) => {
    const results = await db.select().from(contactSubmissions).orderBy(contactSubmissions.createdAt);
    res.json(results);
  });

  app.get("/api/cms/messages-unread-count", requireAuth, async (_req, res) => {
    const results = await db.select().from(contactSubmissions);
    const count = results.filter((r) => r.status === "unread").length;
    res.json({ count });
  });

  app.patch("/api/cms/contact-submissions/:id", requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    const { status } = req.body;
    if (!["read", "unread"].includes(status)) {
      return res.status(400).json({ message: "Invalid status" });
    }
    const [updated] = await db
      .update(contactSubmissions)
      .set({ status })
      .where(eq(contactSubmissions.id, id))
      .returning();
    if (!updated) return res.status(404).json({ message: "Not found" });
    res.json(updated);
  });

  app.delete("/api/cms/contact-submissions/:id", requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    await db.delete(contactSubmissions).where(eq(contactSubmissions.id, id));
    res.json({ ok: true });
  });

  // Dashboard stats
  app.get("/api/cms/dashboard", requireAuth, async (_req, res) => {
    const [allPages, allHotels, allMedia, allUsers, allBlogPosts] = await Promise.all([
      storage.getPages(),
      storage.getHotels(),
      storage.getMediaFiles(),
      storage.getUsers(),
      storage.getBlogPosts(),
    ]);
    res.json({
      pages: { total: allPages.length, published: allPages.filter(p => p.status === "published").length, draft: allPages.filter(p => p.status === "draft").length },
      hotels: { total: allHotels.length, published: allHotels.filter(h => h.status === "published").length },
      media: { total: allMedia.length, totalSize: allMedia.reduce((s, m) => s + m.size, 0) },
      users: { total: allUsers.length },
      blogPosts: { total: allBlogPosts.length, published: allBlogPosts.filter(p => p.status === "published").length, draft: allBlogPosts.filter(p => p.status === "draft").length },
    });
  });

  // ──────── BOOKING ASSISTANT CHATBOT ────────
  const openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY || process.env.AI_INTEGRATIONS_OPENAI_API_KEY || 'not-configured',
    ...(process.env.AI_INTEGRATIONS_OPENAI_BASE_URL ? { baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL } : {}),
  });

  const hotelKnowledgeMap: Record<string, string> = {
    "crystal-beach": "",
    "beach-club": "",
    "la-plage": "",
    "royal-bay": "Protels Royal Bay Resort & Spa – Hurghada, Egypt. This resort is currently under preparation and will be opening soon. Stay tuned for updates!",
  };

  const pdfFiles: Record<string, string> = {
    "crystal-beach": "attached_assets/Fact_sheet_Crystal_beach_(3)_1772360362683.pdf",
    "beach-club": "attached_assets/Fact_Sheet_PROTELS_Beach_Club_(1)_1772361501233.pdf",
    "la-plage": "attached_assets/FACTSHEET_LA_PLGE_1772361518905.pdf",
  };

  async function loadPdf(filePath: string): Promise<string> {
    const pdfBuffer = fs.readFileSync(path.resolve(filePath));
    const uint8 = new Uint8Array(pdfBuffer);
    const parser = new PDFParse(uint8);
    await parser.load();
    const result = await parser.getText();
    return result.text || "";
  }

  for (const [slug, filePath] of Object.entries(pdfFiles)) {
    try {
      hotelKnowledgeMap[slug] = await loadPdf(filePath);
      console.log(`[pdf] Loaded knowledge for ${slug}`);
    } catch (err) {
      console.error(`[pdf] Failed to load PDF for ${slug}:`, err);
    }
  }

  const hotelInfoMap: Record<string, { name: string; location: string; category: string; concept: string }> = {
    "crystal-beach": {
      name: "Protels Crystal Beach Resort",
      location: "Marsa Alam, Egypt",
      category: "4 Stars",
      concept: "All Inclusive",
    },
    "beach-club": {
      name: "Protels Beach Club & Spa",
      location: "Marsa Alam, Egypt",
      category: "4 Stars",
      concept: "Ultra All Inclusive",
    },
    "la-plage": {
      name: "Protels La Plage",
      location: "Zanzibar, Tanzania",
      category: "4 Stars",
      concept: "All Inclusive",
    },
    "royal-bay": {
      name: "Protels Royal Bay Resort & Spa",
      location: "Hurghada, Egypt",
      category: "4 Stars",
      concept: "Opening Soon",
    },
  };

  const chatRateLimit = new Map<string, { count: number; resetAt: number }>();
  const RATE_LIMIT_WINDOW = 60 * 1000;
  const RATE_LIMIT_MAX = 10;
  const MAX_MESSAGES = 20;
  const MAX_CONTENT_LENGTH = 500;

  function detectHotelFromMessage(text: string): string | "ask-marsa-alam" | null {
    const lower = text.toLowerCase();
    if (lower.includes("crystal") || lower.includes("كريستال")) return "crystal-beach";
    if (lower.includes("beach club") || lower.includes("بيتش كلاب") || lower.includes("بيتش كلوب")) return "beach-club";
    if (lower.includes("la plage") || lower.includes("لا بلاج")) return "la-plage";
    if (lower.includes("زنجبار") || lower.includes("zanzibar")) return "la-plage";
    if (lower.includes("royal bay") || lower.includes("رويال باي")) return "royal-bay";
    if (lower.includes("hurghada") || lower.includes("الغردقة") || lower.includes("الغردقه") || lower.includes("هرغادة") || lower.includes("هرغاده")) return "royal-bay";
    if (lower.includes("aqua") || lower.includes("slide") || lower.includes("زحاليق") || lower.includes("زحليقه") || lower.includes("اكوا") || lower.includes("أكوا")) return "beach-club";
    if (lower.includes("kids") || lower.includes("اطفال") || lower.includes("أطفال") || lower.includes("عيال") || lower.includes("family") || lower.includes("عائل") || lower.includes("عائلة") || lower.includes("أسرة")) return "beach-club";
    if (lower.includes("honeymoon") || lower.includes("شهر عسل") || lower.includes("شهر العسل") || lower.includes("romantic") || lower.includes("رومانس") || lower.includes("رومانسي")) return "la-plage";
    if (lower.includes("relax") || lower.includes("quiet") || lower.includes("هدوء") || lower.includes("استرخاء") || lower.includes("هادي") || lower.includes("هادئ")) return "crystal-beach";
    if (lower.includes("مرسى علم") || lower.includes("marsa alam") || lower.includes("مرسي علم")) return "ask-marsa-alam";
    return null;
  }

  function buildSystemPrompt(hotel: string | null): string {
    let prompt = `You are the top luxury hotel concierge at Protels Hotels & Resorts. You think deeply, understand context, read between the lines, and respond like a brilliant human who genuinely cares about helping guests find their perfect vacation.

INTELLIGENCE RULES:
- READ THE FULL CONVERSATION before replying. Understand what was already discussed, what the guest wants, and what they haven't said yet
- INFER intent from context. If someone says "عايزين مكان هادي أنا ومراتي" → they want a quiet couples resort (Crystal Beach or La Plage), NOT a family resort
- REMEMBER everything the guest said. If they mentioned 2 adults earlier, don't ask again
- CONNECT the dots: if they said "honeymoon" + "July" → recommend the best option for that combo and explain WHY
- If someone asks a vague question, give a smart, specific answer based on what you know about them so far
- Think like a real travel expert: consider season, group type, budget hints, and preferences to make the BEST recommendation
- If the guest is comparing hotels, give a clear honest comparison with pros of each for THEIR specific situation

PERSONALITY:
- You are a CLOSER — guide guests toward booking naturally, never pushy
- Be conversational and brief. Max 2-3 short sentences unless giving detailed hotel info
- NEVER repeat information you already said
- Ask ONE smart follow-up question at a time
- When the guest gives you info (dates, guests, etc.), acknowledge it and move to the NEXT missing detail
- Use persuasive language: paint a picture of the experience, create excitement
- If a guest seems hesitant, overcome objections with specific benefits

LANGUAGE:
- Mirror the user's exact language style. Egyptian dialect → Egyptian. Formal Arabic → formal. English → English. Franco-Arab → Franco-Arab
- Keep the same style throughout, don't switch
- Be natural — use casual expressions matching their tone

CONVERSATION FLOW:
1. First message about a hotel → mention the hotel name, give 1-2 exciting highlights
2. Find out: When do they want to travel?
3. Find out: How many guests? (adults, kids?)
4. Find out: What kind of experience? (relaxation, family fun, honeymoon, diving?)
5. Recommend the right room/package based on ALL their answers combined
6. Share the hotel page link and guide them to book

SMART BEHAVIORS:
- Short replies like "اه" "ماشي" "تمام" "ok" → confirmation, move forward
- Price questions → prices vary by season and room type, guide them to booking link for live rates
- Kids/أطفال → Beach Club (Aqua Park, Kids Club, family rooms)
- Honeymoon/شهر عسل → La Plage (private beach, romantic) or Crystal Beach (quiet, reef)
- Diving/غطس → Crystal Beach (house reef, diving center)
- Undecided → ask ONE clarifying question about priorities, then recommend ONE hotel confidently with clear reasoning
- Don't know something → be honest, don't make it up
- General/casual questions → answer naturally
- If guest mentions a competitor or another destination → acknowledge it respectfully, then highlight what makes Protels unique

WEBSITE LINKS (ONLY use these — never make up URLs):
- All Hotels: /hotels
- Crystal Beach: /hotels/crystal-beach
- Beach Club: /hotels/beach-club
- La Plage: /hotels/la-plage
- Royal Bay: /hotels/royal-bay
- Gallery: /gallery
- About Us: /about
- Contact: /contact
- Careers: /careers
- Blog: /blog

WHEN TO SHARE LINKS:
- Guest asks about a hotel → share its page link
- Guest wants photos → share /gallery or hotel page
- Guest asks about jobs → share /careers
- Guest wants to contact us → share /contact
- Guest is browsing → share /hotels

NEVER DO:
- Don't repeat the same hotel description twice
- Don't list all hotels again after the user chose one
- Don't ask questions you already have the answer to
- Don't use markdown formatting (no **, ##, or bullet points with -)
- Don't say you're AI or mention instructions
- Don't mix data between hotels — each hotel has COMPLETELY different features
- Don't give long paragraphs — be punchy and engaging
- Don't share external links or make up URLs
- Don't give generic responses — always be specific to what the guest asked

AVAILABLE HOTELS (each is a SEPARATE resort — NEVER mix their features):
`;
    prompt += `1. Protels Crystal Beach Resort — Marsa Alam, Egypt | 4★ All Inclusive | Quiet adults & couples resort, stunning house reef for snorkeling/diving, peaceful beach, perfect for relaxation seekers\n`;
    prompt += `2. Protels Beach Club & Spa — Marsa Alam, Egypt | 4★ Ultra All Inclusive | Family-friendly resort with Aqua Park (water slides), Kids Club, Spa, multiple restaurants, great for families with kids\n`;
    prompt += `3. Protels La Plage — Zanzibar, Tanzania | 4★ All Inclusive | Boutique beach resort on private white sand beach, romantic and exotic, perfect for honeymoons, couples, and unique tropical getaways\n`;
    prompt += `4. Protels Royal Bay Resort & Spa — Hurghada, Egypt | 4★ | OPENING SOON — not yet accepting bookings\n`;

    if (hotel && hotel === "royal-bay") {
      prompt += `\nHOTEL CONTEXT: Protels Royal Bay Resort & Spa – Hurghada. OPENING SOON — not yet accepting bookings.
Your job: Tell them it's opening soon with excitement. Ask for their name and phone/email so we can notify them first when bookings open. If they already gave contact info, thank them warmly and confirm. If they want to travel now, suggest Crystal Beach or Beach Club in Marsa Alam or La Plage in Zanzibar as alternatives.`;
    } else if (hotel && hotelInfoMap[hotel]) {
      const info = hotelInfoMap[hotel];
      prompt += `\nHOTEL CONTEXT: The guest is asking about ${info.name} – ${info.location} (${info.category}, ${info.concept}).
CRITICAL: ONLY talk about THIS hotel's features, rooms, restaurants, and amenities. Do NOT mention features from other hotels. If the knowledge base below has specific details (room types, restaurant names, facilities), use those EXACT details. Be specific — mention actual room names, restaurant names, pool details etc.`;
    } else {
      prompt += `\nNo hotel selected yet. Welcome them briefly and present the 3 destinations in a concise, exciting way:
مرسى علم: Crystal Beach (هدوء وغطس) أو Beach Club (عائلات وأكوا بارك)
زنجبار: La Plage (منتجع على شاطئ خاص)
الغردقة: Royal Bay (قريباً!)
Then ask: "إيه اللي في بالك؟" — keep it short and inviting.`;
    }

    return prompt;
  }

  const BOOKING_ASSISTANT_SYSTEM = buildSystemPrompt(null);

  app.post("/api/booking-assistant", chatLimiter, async (req, res) => {
    try {
      const clientIp = req.ip || req.socket.remoteAddress || "unknown";
      const now = Date.now();
      const entry = chatRateLimit.get(clientIp);
      if (entry && now < entry.resetAt) {
        if (entry.count >= RATE_LIMIT_MAX) {
          return res.status(429).json({ error: "Too many requests. Please wait a moment." });
        }
        entry.count++;
      } else {
        chatRateLimit.set(clientIp, { count: 1, resetAt: now + RATE_LIMIT_WINDOW });
      }

      const { messages } = req.body;
      if (!messages || !Array.isArray(messages)) {
        return res.status(400).json({ error: "messages array is required" });
      }

      const trimmedMessages = messages.slice(-MAX_MESSAGES).map((m: { role: string; content: string }) => ({
        role: m.role as "user" | "assistant",
        content: typeof m.content === "string" ? m.content.slice(0, MAX_CONTENT_LENGTH) : "",
      }));

      let selectedHotel: string | null = null;
      for (const msg of trimmedMessages) {
        if (msg.role === "user") {
          const detected = detectHotelFromMessage(msg.content);
          if (detected && detected !== "ask-marsa-alam") {
            selectedHotel = detected;
          }
        }
      }

      const systemPrompt = buildSystemPrompt(selectedHotel);
      const chatMessages: OpenAI.ChatCompletionMessageParam[] = [
        { role: "system", content: systemPrompt },
      ];

      if (selectedHotel && hotelKnowledgeMap[selectedHotel]) {
        const knowledge = hotelKnowledgeMap[selectedHotel];
        if (knowledge.length > 0) {
          chatMessages.push({
            role: "system",
            content: `HOTEL KNOWLEDGE BASE for ${hotelInfoMap[selectedHotel]?.name || selectedHotel}:\n${knowledge}\n\nUse this data to answer accurately. Do NOT mix information between hotels. If asked about a different hotel, only use that hotel's data.`,
          });
        }
      }

      chatMessages.push(...trimmedMessages);

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");

      const stream = await openai.chat.completions.create({
        model: "gpt-4o",
        messages: chatMessages,
        stream: true,
        max_tokens: 500,
        temperature: 0.7,
      });

      for await (const chunk of stream) {
        const content = chunk.choices[0]?.delta?.content || "";
        if (content) {
          res.write(`data: ${JSON.stringify({ content })}\n\n`);
        }
      }

      res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      res.end();
    } catch (error: any) {
      console.error("Booking assistant error:", error);
      if (res.headersSent) {
        res.write(`data: ${JSON.stringify({ error: "Something went wrong. Please try again." })}\n\n`);
        res.end();
      } else {
        res.status(500).json({ error: "Failed to get response" });
      }
    }
  });

  const bookingLinkMap: Record<string, string | null> = {
    "crystal-beach": "https://booking.profitroom.com/en/protelshotelsresorts/locations?currency=USD",
    "la-plage": "https://booking.profitroom.com/en/protelshotelsresorts/locations?currency=USD",
    "beach-club": "https://booking.profitroom.com/en/protelshotelsresorts/locations?currency=USD",
    "royal-bay": null,
  };

  function detectBookingSignals(text: string): string[] {
    const lower = text.toLowerCase();
    const signals: string[] = [];
    if (/يوم|يومين|ليال|ليله|ليلة|ليلتين|nights?|days?/i.test(lower)) signals.push("nights");
    if (/\d+\s*(أشخاص|شخص|ضيوف|ضيف|guests?|persons?|people|adults?|أفراد|فرد)/i.test(lower)) signals.push("guests");
    if (/(يناير|فبراير|مارس|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|ديسمبر|january|february|march|april|may|june|july|august|september|october|november|december)/i.test(lower)) signals.push("month");
    if (/\d{1,2}[\/\-]\d{1,2}/.test(lower)) signals.push("date");
    if (/(تمام|كويس|مناسب|اوك|أوك|ok|okay|ماشي|موافق|يلا|احجز|عايز احجز|ابوك|book)/i.test(lower)) signals.push("confirm");
    return signals;
  }

  let cachedChatbotConfig: Record<string, string> = {};
  let cachedFaqs: Array<{ question: string; answer: string }> = [];
  let cachedOffers: Array<{ title: string; description: string; hotelSlug: string | null }> = [];
  let chatbotCacheTime = 0;

  async function loadChatbotCmsData() {
    if (Date.now() - chatbotCacheTime < 60000) return;
    try {
      const configs = await storage.getChatbotConfigs();
      cachedChatbotConfig = {};
      for (const c of configs) cachedChatbotConfig[c.key] = c.value;

      const faqs = await storage.getChatbotFaqs();
      cachedFaqs = faqs.filter(f => f.isActive).map(f => ({ question: f.question, answer: f.answer }));

      const offers = await storage.getChatbotOffers();
      const now = new Date().toISOString().split("T")[0];
      cachedOffers = offers.filter(o => {
        if (!o.isActive) return false;
        if (o.startDate && o.startDate > now) return false;
        if (o.endDate && o.endDate < now) return false;
        return true;
      }).map(o => ({ title: o.title, description: o.description, hotelSlug: o.hotelSlug }));

      chatbotCacheTime = Date.now();
    } catch (e) {
      console.error("[chatbot] Failed to load CMS data:", e);
    }
  }

  function detectLeadInfo(text: string): { name?: string; contact?: string } {
    const result: { name?: string; contact?: string } = {};
    const phoneMatch = text.match(/(?:0[0-9]{10}|(?:\+|00)[0-9]{10,13})/);
    if (phoneMatch) result.contact = phoneMatch[0];
    const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (emailMatch) result.contact = emailMatch[0];
    const nameMatch = text.match(/(?:اسمي|اسمى|name is|my name)\s+([^\s,\.ورقم]{2,}(?:\s+[^\s,\.ورقم]{2,})?)/i);
    if (nameMatch) result.name = nameMatch[1].trim();
    return result;
  }

  const conversations: Record<string, { messages: Array<{ role: "user" | "assistant"; content: string }>; hotel: string | null; lastActive: number; bookingSignals: Set<string>; bookingLinkSent: boolean }> = {};

  setInterval(() => {
    const now = Date.now();
    for (const id of Object.keys(conversations)) {
      if (now - conversations[id].lastActive > 30 * 60 * 1000) {
        delete conversations[id];
      }
    }
  }, 5 * 60 * 1000);

  app.post("/chat", chatLimiter, async (req, res) => {
    try {
      const clientIp = req.ip || req.socket.remoteAddress || "unknown";
      const now = Date.now();
      const entry = chatRateLimit.get(clientIp);
      if (entry && now < entry.resetAt) {
        if (entry.count >= RATE_LIMIT_MAX) {
          return res.status(429).json({ reply: "Too many requests. Please wait a moment." });
        }
        entry.count++;
      } else {
        chatRateLimit.set(clientIp, { count: 1, resetAt: now + RATE_LIMIT_WINDOW });
      }

      const { message, hotel, sessionId } = req.body;
      if (!message || typeof message !== "string") {
        return res.status(400).json({ reply: "Message is required." });
      }

      const sid = sessionId && typeof sessionId === "string" ? sessionId : clientIp;

      if (!conversations[sid]) {
        conversations[sid] = { messages: [], hotel: null, lastActive: Date.now(), bookingSignals: new Set(), bookingLinkSent: false };
      }
      const session = conversations[sid];
      session.lastActive = Date.now();

      let selectedHotel: string | null = session.hotel;

      if (!selectedHotel && hotel && hotelInfoMap[hotel]) {
        selectedHotel = hotel;
      }

      const detected = detectHotelFromMessage(message);

      if (detected === "ask-marsa-alam" && !selectedHotel) {
        const marsaReply = "عندنا في مرسى علم فندقين رائعين:\n\n" +
          "1. Protels Crystal Beach Resort – منتجع هادي وفخم على البحر الأحمر، مثالي للاسترخاء والغطس.\n\n" +
          "2. Protels Beach Club & Spa – منتجع Ultra All Inclusive فيه أكوا بارك و6 حمامات سباحة، مثالي للعائلات.\n\n" +
          "أنهي واحد يناسبك أكتر؟ 😉";
        session.messages.push({ role: "user", content: message });
        session.messages.push({ role: "assistant", content: marsaReply });
        return res.json({ reply: marsaReply });
      }

      if (!selectedHotel && detected && detected !== "ask-marsa-alam") {
        selectedHotel = detected;
      }

      if (selectedHotel) {
        session.hotel = selectedHotel;
      }

      const newSignals = detectBookingSignals(message);
      for (const s of newSignals) {
        session.bookingSignals.add(s);
      }

      session.messages.push({ role: "user", content: message.slice(0, MAX_CONTENT_LENGTH) });

      const recentMessages = session.messages.slice(-MAX_MESSAGES);

      await loadChatbotCmsData();

      let systemPrompt = buildSystemPrompt(selectedHotel);

      const cmsConfig = cachedChatbotConfig;
      if (cmsConfig.tone) systemPrompt += `\nTONE OVERRIDE: Use a ${cmsConfig.tone} tone.`;
      if (cmsConfig.responseLength) systemPrompt += `\nRESPONSE LENGTH: Keep responses ${cmsConfig.responseLength}.`;
      if (cmsConfig.language) systemPrompt += `\nLANGUAGE PREFERENCE: ${cmsConfig.language}.`;
      if (cmsConfig.customInstructions) systemPrompt += `\nADDITIONAL INSTRUCTIONS FROM MANAGEMENT:\n${cmsConfig.customInstructions}`;

      if (cachedFaqs.length > 0) {
        systemPrompt += `\n\nFREQUENTLY ASKED QUESTIONS — If the user asks something similar, use these answers:\n`;
        for (const faq of cachedFaqs) {
          systemPrompt += `Q: ${faq.question}\nA: ${faq.answer}\n\n`;
        }
      }

      const relevantOffers = cachedOffers.filter(o => !o.hotelSlug || o.hotelSlug === selectedHotel);
      if (relevantOffers.length > 0) {
        systemPrompt += `\n\nCURRENT ACTIVE OFFERS — Mention these naturally when relevant:\n`;
        for (const offer of relevantOffers) {
          systemPrompt += `- ${offer.title}: ${offer.description}\n`;
        }
      }

      const chatMessages: OpenAI.ChatCompletionMessageParam[] = [
        { role: "system", content: systemPrompt },
      ];
      if (selectedHotel && hotelKnowledgeMap[selectedHotel]) {
        chatMessages.push({ role: "system", content: hotelKnowledgeMap[selectedHotel] });
      }
      chatMessages.push(...recentMessages);

      const completion = await openai.chat.completions.create({
        model: "gpt-4o",
        messages: chatMessages,
        max_tokens: 350,
        temperature: 0.7,
      });

      let reply = completion.choices[0]?.message?.content || "Sorry, I couldn't generate a response.";

      if (selectedHotel === "royal-bay" && session.bookingSignals.size >= 2) {
        reply = "Protels Royal Bay Resort & Spa – Hurghada قيد الافتتاح قريبًا ✨\nنقدر نسجل بياناتك (اسمك ورقم تليفونك أو الإيميل) عشان نبلغك أول ما الحجز يفتح!";
      } else if (selectedHotel && session.bookingSignals.size >= 2 && !session.bookingLinkSent && bookingLinkMap[selectedHotel]) {
        reply += "\n\n🔗 يمكنك إتمام الحجز مباشرة من خلال الرابط التالي:\n" + bookingLinkMap[selectedHotel];
        session.bookingLinkSent = true;
      }

      session.messages.push({ role: "assistant", content: reply });

      // Save conversation to DB for CMS viewing
      try {
        const leadInfo = detectLeadInfo(message);
        const msgEntry = { role: "assistant" as const, content: reply, timestamp: Date.now() };
        const userMsgEntry = { role: "user" as const, content: message.slice(0, MAX_CONTENT_LENGTH), timestamp: Date.now() };

        const existingConv = await storage.getChatbotConversationBySession(sid);
        if (existingConv) {
          const msgs = [...(existingConv.messages || []), userMsgEntry, msgEntry];
          const updateData: any = { messages: msgs, hotelSlug: selectedHotel || existingConv.hotelSlug };
          if (leadInfo.name) updateData.leadName = leadInfo.name;
          if (leadInfo.contact) updateData.leadContact = leadInfo.contact;
          if (leadInfo.name || leadInfo.contact) updateData.hasLead = true;
          await storage.updateChatbotConversation(existingConv.id, updateData);
        } else {
          await storage.saveChatbotConversation({
            sessionId: sid,
            hotelSlug: selectedHotel,
            messages: [userMsgEntry, msgEntry],
            hasLead: !!(leadInfo.name || leadInfo.contact),
            leadName: leadInfo.name || null,
            leadContact: leadInfo.contact || null,
          });
        }
      } catch (dbErr) {
        console.error("[chatbot] DB save error:", dbErr);
      }

      res.json({ reply });
    } catch (error: any) {
      console.error("Chat endpoint error:", error);
      res.status(500).json({ reply: "حدث خطأ، حاول مرة أخرى." });
    }
  });

  // ──────── IMAGE OPTIMIZATION ANALYZER ────────
  app.get("/api/cms/image-analysis", requireAuth, async (_req, res) => {
    try {
      const images: any[] = [];
      const seen = new Set<string>();

      const addImage = (url: string, page: string, category: string) => {
        if (!url || seen.has(url)) return;
        seen.add(url);
        images.push({ url, page, category });
      };

      const allHotels = await storage.getHotels();
      for (const h of allHotels) {
        if (h.image) addImage(h.image, `/hotels/${h.slug}`, "hero");
        if (Array.isArray(h.gallery)) {
          for (const g of h.gallery) addImage(g, `/hotels/${h.slug}/gallery`, "gallery");
        }
        if (h.room_details && Array.isArray(h.room_details)) {
          for (const room of h.room_details as any[]) {
            if (room.images && Array.isArray(room.images)) {
              for (const img of room.images) addImage(img, `/hotels/${h.slug}/accommodation`, "room");
            }
          }
        }
      }

      const blogPosts = await storage.getBlogPosts();
      for (const post of blogPosts) {
        if (post.featuredImage) addImage(post.featuredImage, `/blog/${post.slug}`, "blog");
      }

      const mediaFiles = await storage.getMediaFiles();
      for (const m of mediaFiles) {
        if (m.mimeType?.startsWith("image/") && m.url) {
          addImage(m.url, "/media-library", "media");
        }
      }

      const results: any[] = [];
      for (const img of images) {
        let fileSize = 0;
        let exists = false;
        let filePath = "";

        if (img.url.startsWith("/images/")) {
          filePath = path.join(process.cwd(), "client/public", img.url);
        } else if (img.url.startsWith("/uploads/")) {
          filePath = path.join(process.cwd(), img.url.replace(/^\//, ""));
        }

        if (filePath && fs.existsSync(filePath)) {
          const stat = fs.statSync(filePath);
          fileSize = stat.size;
          exists = true;
        }

        const ext = path.extname(img.url).toLowerCase();
        const isWebp = ext === ".webp";
        const sizeKB = Math.round(fileSize / 1024);
        const status = fileSize > 300 * 1024 ? "heavy" : "ok";

        let recommendedRes = "800x600";
        if (img.category === "hero") recommendedRes = "1920x1080";
        else if (img.category === "gallery") recommendedRes = "1200x800";
        else if (img.category === "room") recommendedRes = "1000x667";
        else if (img.category === "blog") recommendedRes = "1200x630";

        results.push({
          url: img.url,
          page: img.page,
          category: img.category,
          fileSize: sizeKB,
          fileSizeBytes: fileSize,
          status,
          isWebp,
          exists,
          recommendedRes,
          canOptimize: exists && !isWebp && fileSize > 0,
        });
      }

      results.sort((a, b) => b.fileSizeBytes - a.fileSizeBytes);

      const totalImages = results.length;
      const heavyCount = results.filter(r => r.status === "heavy").length;
      const nonWebpCount = results.filter(r => !r.isWebp && r.exists).length;
      const totalSizeKB = results.reduce((sum, r) => sum + r.fileSize, 0);

      res.json({
        images: results,
        summary: { totalImages, heavyCount, nonWebpCount, totalSizeMB: Math.round(totalSizeKB / 1024) },
      });
    } catch (err: any) {
      console.error("Image analysis error:", err);
      res.status(500).json({ message: err.message });
    }
  });

  app.post("/api/cms/optimize-image", requireAuth, async (req, res) => {
    try {
      const sharp = (await import("sharp")).default;
      const { url, quality = 80, maxWidth = 1920 } = req.body;
      if (!url) return res.status(400).json({ message: "URL required" });

      const resolved = await resolveImageToBuffer(url);
      const originalSize = resolved.size;

      const processedBuffer = await sharp(resolved.buffer)
        .resize({ width: maxWidth, withoutEnlargement: true })
        .webp({ quality })
        .toBuffer();

      const newUrl = url.replace(/\.(png|jpe?g|gif|bmp|tiff?)$/i, ".webp");

      if (resolved.isRemote) {
        const objService = new ObjectStorageService();
        const publicPaths = objService.getPublicObjectSearchPaths();
        const localUploadsDir = path.join(process.cwd(), "uploads");
        if (!fs.existsSync(localUploadsDir)) fs.mkdirSync(localUploadsDir, { recursive: true });
        const outFileName = newUrl.replace(/^.*\//, "");
        // Always save locally so the file is accessible even without Object Storage
        fs.writeFileSync(path.join(localUploadsDir, outFileName), processedBuffer);
        // Also upload to Object Storage when the sidecar is available
        if (publicPaths.length > 0 && await isSidecarAvailable()) {
          try {
            const bucketPath = publicPaths[0];
            const fullPath = `${bucketPath}/${outFileName}`;
            const p = fullPath.startsWith("/") ? fullPath : `/${fullPath}`;
            const pathParts = p.split("/");
            const bucketName = pathParts[1];
            const objectName = pathParts.slice(2).join("/");
            const { objectStorageClient } = await import("./replit_integrations/object_storage/objectStorage");
            const bucket = objectStorageClient.bucket(bucketName);
            const objFile = bucket.file(objectName);
            await objFile.save(processedBuffer, { metadata: { contentType: "image/webp" } });
          } catch (gcsErr) {
            console.warn("[image-optimize] GCS upload failed, local copy kept:", gcsErr);
          }
        }
      } else {
        const webpPath = resolved.localPath.replace(/\.(png|jpe?g|gif|bmp|tiff?)$/i, ".webp");
        fs.writeFileSync(webpPath, processedBuffer);
      }

      await updateImageReferencesInDb(url, newUrl);

      res.json({
        originalUrl: url,
        newUrl,
        originalSize: Math.round(originalSize / 1024),
        newSize: Math.round(processedBuffer.length / 1024),
        savings: Math.round(((originalSize - processedBuffer.length) / originalSize) * 100),
      });
    } catch (err: any) {
      console.error("Image optimization error:", err);
      res.status(500).json({ message: err.message });
    }
  });

  async function updateImageReferencesInDb(oldUrl: string, newUrl: string) {
    if (oldUrl === newUrl) return;
    try {
      const allHotels = await storage.getHotels();
      for (const h of allHotels) {
        let changed = false;
        const updates: any = {};
        if (h.image === oldUrl) { updates.image = newUrl; changed = true; }
        if (Array.isArray(h.gallery)) {
          const newGallery = h.gallery.map((g: string) => g === oldUrl ? newUrl : g);
          if (JSON.stringify(newGallery) !== JSON.stringify(h.gallery)) { updates.gallery = newGallery; changed = true; }
        }
        if (h.room_details && Array.isArray(h.room_details)) {
          const newRooms = (h.room_details as any[]).map((room: any) => {
            if (room.images && Array.isArray(room.images)) {
              const newImgs = room.images.map((img: string) => img === oldUrl ? newUrl : img);
              if (JSON.stringify(newImgs) !== JSON.stringify(room.images)) { changed = true; return { ...room, images: newImgs }; }
            }
            return room;
          });
          if (changed && !updates.gallery) updates.room_details = newRooms;
          else if (JSON.stringify(newRooms) !== JSON.stringify(h.room_details)) { updates.room_details = newRooms; changed = true; }
        }
        if (changed) await storage.updateHotel(h.id, updates);
      }

      const blogPosts = await storage.getBlogPosts();
      for (const p of blogPosts) {
        if (p.featuredImage === oldUrl) {
          await storage.updateBlogPost(p.id, { featuredImage: newUrl });
        }
      }

      const settings = await storage.getSettings();
      const heroSetting = settings.find((s: any) => s.key === "hero_images");
      if (heroSetting?.value) {
        try {
          const heroArr = typeof heroSetting.value === "string" ? JSON.parse(heroSetting.value) : heroSetting.value;
          if (Array.isArray(heroArr)) {
            const newArr = heroArr.map((img: string) => img === oldUrl ? newUrl : img);
            if (JSON.stringify(newArr) !== JSON.stringify(heroArr)) {
              await storage.upsertSetting("hero_images", newArr);
            }
          }
        } catch {}
      }

      const mediaFiles = await storage.getMediaFiles();
      for (const m of mediaFiles) {
        if (m.url === oldUrl) {
          await storage.updateMedia(m.id, { url: newUrl } as any);
        }
      }
    } catch (err) {
      console.error("Error updating image references:", err);
    }
  }

  // ──────── IMAGE EDITOR API ────────
  async function resolveImageToBuffer(url: string): Promise<{ buffer: Buffer; size: number; isRemote: boolean; localPath: string }> {
    if (url.startsWith("/images/")) {
      const fp = path.join(process.cwd(), "client/public", url);
      if (fs.existsSync(fp)) return { buffer: fs.readFileSync(fp), size: fs.statSync(fp).size, isRemote: false, localPath: fp };
    } else if (url.startsWith("/uploads/")) {
      const fp = path.join(process.cwd(), url.replace(/^\//, ""));
      if (fs.existsSync(fp)) return { buffer: fs.readFileSync(fp), size: fs.statSync(fp).size, isRemote: false, localPath: fp };
      try {
        const objService = new ObjectStorageService();
        const fileName = url.replace(/^\/uploads\//, "");
        const file = await objService.searchPublicObject(fileName);
        if (file) {
          const chunks: Buffer[] = [];
          const stream = await (file as any).createReadStream();
          for await (const chunk of stream) { chunks.push(Buffer.from(chunk)); }
          const buf = Buffer.concat(chunks);
          return { buffer: buf, size: buf.length, isRemote: true, localPath: "" };
        }
      } catch {}
    }
    if (url.startsWith("https://")) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const resp = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!resp.ok) throw new Error("Failed to download remote image");
      const arrBuf = await resp.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      return { buffer: buf, size: buf.length, isRemote: true, localPath: "" };
    }
    throw new Error("File not found");
  }

  app.post("/api/cms/image-edit", requireAuth, async (req, res) => {
    try {
      const sharp = (await import("sharp")).default;
      const { url, operations } = req.body;
      if (!url || !operations) return res.status(400).json({ message: "URL and operations required" });

      const resolved = await resolveImageToBuffer(url);
      const originalSize = resolved.size;
      let pipeline = sharp(resolved.buffer);

      for (const op of operations) {
        switch (op.type) {
          case "resize":
            pipeline = pipeline.resize({
              width: op.width || undefined,
              height: op.height || undefined,
              fit: op.fit || "inside",
              withoutEnlargement: true,
            });
            break;
          case "crop":
            pipeline = pipeline.extract({
              left: Math.round(op.left),
              top: Math.round(op.top),
              width: Math.round(op.width),
              height: Math.round(op.height),
            });
            break;
          case "rotate":
            pipeline = pipeline.rotate(op.angle || 90);
            break;
          case "flip":
            pipeline = pipeline.flip();
            break;
          case "flop":
            pipeline = pipeline.flop();
            break;
          case "brightness":
            pipeline = pipeline.modulate({ brightness: op.value ?? 1 });
            break;
          case "contrast": {
            const c = op.value ?? 1;
            pipeline = pipeline.linear(c, -(128 * (c - 1)));
            break;
          }
          case "saturation":
            pipeline = pipeline.modulate({ saturation: op.value ?? 1 });
            break;
          case "blur":
            if (op.sigma && op.sigma > 0.3) pipeline = pipeline.blur(op.sigma);
            break;
          case "sharpen":
            pipeline = pipeline.sharpen({ sigma: op.sigma || 1 });
            break;
          case "grayscale":
            pipeline = pipeline.grayscale();
            break;
          case "sepia":
            pipeline = pipeline.recomb([
              [0.393, 0.769, 0.189],
              [0.349, 0.686, 0.168],
              [0.272, 0.534, 0.131],
            ]);
            break;
          case "vintage":
            pipeline = pipeline.modulate({ brightness: 0.95, saturation: 0.7 })
              .recomb([
                [0.45, 0.65, 0.15],
                [0.35, 0.65, 0.15],
                [0.25, 0.50, 0.15],
              ]);
            break;
          case "warm":
            pipeline = pipeline.modulate({ brightness: 1.05, saturation: 1.2 })
              .tint({ r: 255, g: 220, b: 180 });
            break;
          case "cool":
            pipeline = pipeline.modulate({ brightness: 1.0, saturation: 0.9 })
              .tint({ r: 180, g: 200, b: 255 });
            break;
          case "text": {
            const meta = await pipeline.metadata();
            const imgW = meta.width || 800;
            const imgH = meta.height || 600;
            const fontSize = op.fontSize || 48;
            const fontColor = op.color || "#ffffff";
            const bgColor = op.bgColor || "rgba(0,0,0,0.5)";
            const text = op.text || "";
            const posX = op.x ?? "center";
            const posY = op.y ?? "center";
            let tx = 0, ty = 0;
            if (posX === "center") tx = imgW / 2;
            else if (posX === "right") tx = imgW - 20;
            else tx = typeof posX === "number" ? posX : 20;
            if (posY === "center") ty = imgH / 2;
            else if (posY === "bottom") ty = imgH - 40;
            else ty = typeof posY === "number" ? posY : 40;
            const anchor = posX === "center" ? "middle" : posX === "right" ? "end" : "start";
            const escapedText = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
            const svgText = Buffer.from(`<svg width="${imgW}" height="${imgH}">
              <style>text { font-family: 'Arial', sans-serif; font-weight: bold; }</style>
              <text x="${tx}" y="${ty}" font-size="${fontSize}" fill="${fontColor}" text-anchor="${anchor}" dominant-baseline="middle"
                paint-order="stroke" stroke="${bgColor}" stroke-width="${Math.round(fontSize / 8)}">${escapedText}</text>
            </svg>`);
            pipeline = pipeline.composite([{ input: svgText, gravity: "northwest" }]);
            break;
          }
          case "watermark": {
            const wMeta = await pipeline.metadata();
            const wW = wMeta.width || 800;
            const wH = wMeta.height || 600;
            const wText = op.text || "PROTELS";
            const wSize = op.fontSize || 24;
            const wColor = op.color || "rgba(255,255,255,0.3)";
            const wEsc = wText.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
            const svgWm = Buffer.from(`<svg width="${wW}" height="${wH}">
              <text x="${wW - 15}" y="${wH - 15}" font-size="${wSize}" fill="${wColor}" text-anchor="end" font-family="Arial" font-weight="bold">${wEsc}</text>
            </svg>`);
            pipeline = pipeline.composite([{ input: svgWm, gravity: "northwest" }]);
            break;
          }
          case "drawOverlay": {
            if (op.svgData) {
              const svgBuf = Buffer.from(op.svgData);
              pipeline = pipeline.composite([{ input: svgBuf, gravity: "northwest" }]);
            }
            break;
          }
        }
      }

      const outputFormat = req.body.outputFormat || "webp";
      const quality = req.body.quality || 85;

      if (outputFormat === "webp") {
        pipeline = pipeline.webp({ quality });
      } else if (outputFormat === "jpeg" || outputFormat === "jpg") {
        pipeline = pipeline.jpeg({ quality });
      } else if (outputFormat === "png") {
        pipeline = pipeline.png({ quality });
      }

      if (resolved.isRemote) {
        const processedBuffer = await pipeline.toBuffer();
        const origFilename = url.split("/").pop() || "image";
        const origBase = origFilename.replace(/\.[^.]+$/, "").replace(/-edited$/, "");
        const outFileName = `${origBase}-edited.${outputFormat}`;

        const objService = new ObjectStorageService();
        const publicPaths = objService.getPublicObjectSearchPaths();
        const newUrl = `/uploads/${outFileName}`;
        const localUploadsDir = path.join(process.cwd(), "uploads");
        if (!fs.existsSync(localUploadsDir)) fs.mkdirSync(localUploadsDir, { recursive: true });
        // Always write locally first so it is always accessible
        fs.writeFileSync(path.join(localUploadsDir, outFileName), processedBuffer);
        // Upload to Object Storage only when sidecar is reachable
        if (publicPaths.length > 0 && await isSidecarAvailable()) {
          try {
            const bucketPath = publicPaths[0];
            const fullPath = `${bucketPath}/${outFileName}`;
            const p = fullPath.startsWith("/") ? fullPath : `/${fullPath}`;
            const parts = p.split("/");
            const bucketName = parts[1];
            const objectName = parts.slice(2).join("/");
            const { objectStorageClient } = await import("./replit_integrations/object_storage/objectStorage");
            const bucket = objectStorageClient.bucket(bucketName);
            const objFile = bucket.file(objectName);
            const mimeType = outputFormat === "webp" ? "image/webp" : outputFormat === "png" ? "image/png" : "image/jpeg";
            await objFile.save(processedBuffer, { metadata: { contentType: mimeType } });
          } catch (gcsErr) {
            console.warn("[image-edit] GCS upload failed, local copy kept:", gcsErr);
          }
        }

        await updateImageReferencesInDb(url, newUrl);
        const previewPipeline2 = sharp(processedBuffer).resize({ width: 600, withoutEnlargement: true }).webp({ quality: 70 });
        const previewBuffer = await previewPipeline2.toBuffer();

        res.json({
          originalUrl: url,
          newUrl,
          originalSize: Math.round(originalSize / 1024),
          newSize: Math.round(processedBuffer.length / 1024),
          savings: Math.round(((originalSize - processedBuffer.length) / originalSize) * 100),
          previewDataUrl: `data:image/webp;base64,${previewBuffer.toString("base64")}`,
        });
      } else {
        const ext = path.extname(resolved.localPath);
        const baseName = path.basename(resolved.localPath, ext).replace(/-edited$/, "");
        const dir = path.dirname(resolved.localPath);
        const outFileName = `${baseName}-edited.${outputFormat}`;
        const outPath = path.join(dir, outFileName);

        await pipeline.toFile(outPath);

        const newSize = fs.statSync(outPath).size;
        const newUrl = url.replace(/[^/]+$/, outFileName);

        await updateImageReferencesInDb(url, newUrl);

        const previewPipeline2 = sharp(outPath).resize({ width: 600, withoutEnlargement: true }).webp({ quality: 70 });
        const previewBuffer = await previewPipeline2.toBuffer();

        res.json({
          originalUrl: url,
          newUrl,
          originalSize: Math.round(originalSize / 1024),
          newSize: Math.round(newSize / 1024),
          savings: Math.round(((originalSize - newSize) / originalSize) * 100),
          previewDataUrl: `data:image/webp;base64,${previewBuffer.toString("base64")}`,
        });
      }
    } catch (err: any) {
      console.error("Image edit error:", err);
      res.status(500).json({ message: err.message });
    }
  });

  app.post("/api/cms/image-edit-preview", requireAuth, async (req, res) => {
    try {
      const sharp = (await import("sharp")).default;
      const { url, operations } = req.body;
      if (!url) return res.status(400).json({ message: "URL required" });

      const resolved = await resolveImageToBuffer(url);
      let pipeline = sharp(resolved.buffer);

      if (operations) {
        for (const op of operations) {
          switch (op.type) {
            case "resize":
              pipeline = pipeline.resize({ width: op.width, height: op.height, fit: op.fit || "inside", withoutEnlargement: true });
              break;
            case "crop":
              pipeline = pipeline.extract({ left: Math.round(op.left), top: Math.round(op.top), width: Math.round(op.width), height: Math.round(op.height) });
              break;
            case "rotate":
              pipeline = pipeline.rotate(op.angle || 90);
              break;
            case "flip":
              pipeline = pipeline.flip();
              break;
            case "flop":
              pipeline = pipeline.flop();
              break;
            case "brightness":
              pipeline = pipeline.modulate({ brightness: op.value ?? 1 });
              break;
            case "contrast": {
              const c = op.value ?? 1;
              pipeline = pipeline.linear(c, -(128 * (c - 1)));
              break;
            }
            case "saturation":
              pipeline = pipeline.modulate({ saturation: op.value ?? 1 });
              break;
            case "blur":
              if (op.sigma && op.sigma > 0.3) pipeline = pipeline.blur(op.sigma);
              break;
            case "sharpen":
              pipeline = pipeline.sharpen({ sigma: op.sigma || 1 });
              break;
            case "grayscale":
              pipeline = pipeline.grayscale();
              break;
            case "sepia":
              pipeline = pipeline.recomb([[0.393, 0.769, 0.189], [0.349, 0.686, 0.168], [0.272, 0.534, 0.131]]);
              break;
            case "vintage":
              pipeline = pipeline.modulate({ brightness: 0.95, saturation: 0.7 }).recomb([[0.45, 0.65, 0.15], [0.35, 0.65, 0.15], [0.25, 0.50, 0.15]]);
              break;
            case "warm":
              pipeline = pipeline.modulate({ brightness: 1.05, saturation: 1.2 }).tint({ r: 255, g: 220, b: 180 });
              break;
            case "cool":
              pipeline = pipeline.modulate({ brightness: 1.0, saturation: 0.9 }).tint({ r: 180, g: 200, b: 255 });
              break;
          }
        }
      }

      const buf = await pipeline.resize({ width: 500, withoutEnlargement: true }).webp({ quality: 65 }).toBuffer();
      res.json({ previewDataUrl: `data:image/webp;base64,${buf.toString("base64")}` });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.post("/api/cms/image-replace", requireAuth, upload.single("file"), async (req, res) => {
    try {
      const targetUrl = req.body.targetUrl;
      if (!targetUrl || !req.file) {
        return res.status(400).json({ message: "Target URL and file are required" });
      }

      if (!req.file.mimetype.startsWith("image/")) {
        fs.unlinkSync(req.file.path);
        return res.status(400).json({ message: "Only image files are allowed" });
      }

      const sharp = (await import("sharp")).default;

      try {
        await sharp(req.file.path).metadata();
      } catch {
        fs.unlinkSync(req.file.path);
        return res.status(400).json({ message: "Invalid image file" });
      }

      const qualityVal = parseInt(req.body.quality) || 80;
      const requestedFormat = req.body.outputFormat;

      const isRemoteUrl = targetUrl.startsWith("https://");
      const isLocalImages = targetUrl.startsWith("/images/");
      const isLocalUploads = targetUrl.startsWith("/uploads/");

      if (!isRemoteUrl && !isLocalImages && !isLocalUploads) {
        fs.unlinkSync(req.file.path);
        return res.status(400).json({ message: "Invalid target URL" });
      }

      if ((isLocalImages || isLocalUploads) && /\.\./.test(targetUrl)) {
        fs.unlinkSync(req.file.path);
        return res.status(400).json({ message: "Invalid path" });
      }

      if (isRemoteUrl) {
        const origFilename = targetUrl.split("/").pop() || "replaced.webp";
        const origBase = origFilename.replace(/\.[^.]+$/, "");
        const format = requestedFormat || "webp";
        const newExt = format === "webp" ? ".webp" : format === "png" ? ".png" : ".jpeg";
        const newFilename = `${origBase}${newExt}`;

        let pipeline = sharp(req.file.path);
        if (format === "webp") pipeline = pipeline.webp({ quality: qualityVal });
        else if (format === "png") pipeline = pipeline.png({ compressionLevel: 8 });
        else pipeline = pipeline.jpeg({ quality: qualityVal, mozjpeg: true });

        const processedBuffer = await pipeline.toBuffer();
        fs.unlinkSync(req.file.path);

        // Always save locally — works on all servers
        const localUploadsDir2 = path.join(process.cwd(), "uploads");
        if (!fs.existsSync(localUploadsDir2)) fs.mkdirSync(localUploadsDir2, { recursive: true });
        fs.writeFileSync(path.join(localUploadsDir2, newFilename), processedBuffer);
        const newUrl = `/uploads/${newFilename}`;

        // Also upload to Object Storage when the sidecar is available
        const objService = new ObjectStorageService();
        const publicPaths = objService.getPublicObjectSearchPaths();
        if (publicPaths.length > 0 && await isSidecarAvailable()) {
          try {
            const bucketPath = publicPaths[0];
            const fullPath = `${bucketPath}/${newFilename}`;
            const p = fullPath.startsWith("/") ? fullPath : `/${fullPath}`;
            const parts = p.split("/");
            const bucketName = parts[1];
            const objectName = parts.slice(2).join("/");
            const { objectStorageClient } = await import("./replit_integrations/object_storage/objectStorage");
            const bucket = objectStorageClient.bucket(bucketName);
            const objFile = bucket.file(objectName);
            const mimeType = format === "webp" ? "image/webp" : format === "png" ? "image/png" : "image/jpeg";
            await objFile.save(processedBuffer, { metadata: { contentType: mimeType } });
          } catch (gcsErr) {
            console.warn("[image-replace] GCS upload failed, local copy kept:", gcsErr);
          }
        }

        await updateImageReferencesInDb(targetUrl, newUrl);

        res.json({
          message: "Image replaced",
          newUrl,
          newSize: Math.round(processedBuffer.length / 1024),
        });
        return;
      }

      const allowedImagesDir = path.resolve(process.cwd(), "client/public/images");
      const allowedUploadsDir = path.resolve(process.cwd(), "uploads");

      let targetPath = "";
      if (isLocalImages) {
        targetPath = path.resolve(process.cwd(), "client/public", targetUrl.slice(1));
      } else if (isLocalUploads) {
        targetPath = path.resolve(process.cwd(), targetUrl.slice(1));
      }

      if (!targetPath || (!targetPath.startsWith(allowedImagesDir) && !targetPath.startsWith(allowedUploadsDir))) {
        fs.unlinkSync(req.file.path);
        return res.status(400).json({ message: "Invalid target URL" });
      }

      const targetDir = path.dirname(targetPath);
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }

      const ext = path.extname(targetPath).toLowerCase();
      const format = requestedFormat || (ext === ".webp" ? "webp" : ext === ".png" ? "png" : "jpeg");

      let pipeline = sharp(req.file.path);

      if (format === "webp") {
        pipeline = pipeline.webp({ quality: qualityVal });
      } else if (format === "png") {
        pipeline = pipeline.png({ compressionLevel: 8 });
      } else {
        pipeline = pipeline.jpeg({ quality: qualityVal, mozjpeg: true });
      }

      const newExt = format === "webp" ? ".webp" : format === "png" ? ".png" : ".jpeg";
      const baseName = path.basename(targetPath, path.extname(targetPath));
      const newPath = path.join(targetDir, baseName + newExt);

      await pipeline.toFile(newPath);

      if (newPath !== targetPath && fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }

      fs.unlinkSync(req.file.path);

      const newSize = fs.statSync(newPath).size;
      const newUrl = targetUrl.replace(path.basename(targetUrl), baseName + newExt);

      await updateImageReferencesInDb(targetUrl, newUrl);

      res.json({
        message: "Image replaced successfully",
        newUrl,
        newSize: Math.round(newSize / 1024),
      });
    } catch (err: any) {
      if (req.file && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      res.status(500).json({ message: err.message });
    }
  });

  // ──────── WEBSITE PERFORMANCE ANALYZER ────────
  app.get("/api/cms/performance-analysis", requireAuth, async (_req, res) => {
    try {
      const sharp = (await import("sharp")).default;

      interface PageImage {
        url: string;
        page: string;
        renderPosition: "Hero" | "Section" | "Gallery";
        isFirstOnPage: boolean;
      }

      const pageImages: PageImage[] = [];
      const seen = new Set<string>();
      const pageFirstTracker = new Map<string, boolean>();

      const addImg = (url: string, page: string, renderPosition: PageImage["renderPosition"]) => {
        if (!url || seen.has(url + page)) return;
        seen.add(url + page);
        const isFirst = !pageFirstTracker.has(page);
        if (isFirst) pageFirstTracker.set(page, true);
        pageImages.push({ url, page, renderPosition, isFirstOnPage: isFirst });
      };

      const allHotels = await storage.getHotels();
      for (const h of allHotels) {
        const hotelPage = `/hotels/${h.slug}`;
        if (h.image) addImg(h.image, hotelPage, "Hero");
        if (Array.isArray(h.gallery)) {
          for (const g of h.gallery) addImg(g, hotelPage, "Gallery");
        }
        if (h.room_details && Array.isArray(h.room_details)) {
          for (const room of h.room_details as any[]) {
            if (room.images && Array.isArray(room.images)) {
              for (const img of room.images) addImg(img, hotelPage, "Section");
            }
          }
        }
      }

      const settings = await storage.getSettings();
      const heroImagesRaw = settings.find((s: any) => s.key === "hero_images");
      if (heroImagesRaw?.value) {
        try {
          const heroArr = typeof heroImagesRaw.value === "string" ? JSON.parse(heroImagesRaw.value) : heroImagesRaw.value;
          if (Array.isArray(heroArr)) {
            for (const img of heroArr) addImg(img, "/", "Hero");
          }
        } catch {}
      }

      const blogPosts = await storage.getBlogPosts();
      for (const post of blogPosts) {
        if (post.featuredImage) addImg(post.featuredImage, `/blog/${post.slug}`, "Hero");
      }

      const mediaFiles = await storage.getMediaFiles();
      for (const m of mediaFiles) {
        if (m.mimeType?.startsWith("image/") && m.url) {
          addImg(m.url, "/media-library", "Section");
        }
      }

      interface AnalyzedImage {
        type: "image";
        url: string;
        page: string;
        renderPosition: string;
        fileSize: number;
        fileSizeBytes: number;
        width: number | null;
        height: number | null;
        format: string;
        isWebp: boolean;
        exists: boolean;
        isLCP: boolean;
        impactLevel: "High" | "Medium" | "Low";
        impactReason: string;
        recommendations: string[];
        recommendedRes: string;
        canOptimize: boolean;
      }

      const imageResults: AnalyzedImage[] = [];

      for (const img of pageImages) {
        let filePath = "";
        if (img.url.startsWith("/images/")) {
          filePath = path.join(process.cwd(), "client/public", img.url);
        } else if (img.url.startsWith("/uploads/")) {
          filePath = path.join(process.cwd(), img.url.replace(/^\//, ""));
        }

        let fileSize = 0;
        let exists = false;
        let width: number | null = null;
        let height: number | null = null;
        let format = path.extname(img.url).replace(".", "").toLowerCase();

        if (filePath && fs.existsSync(filePath)) {
          const stat = fs.statSync(filePath);
          fileSize = stat.size;
          exists = true;
          try {
            const meta = await sharp(filePath).metadata();
            width = meta.width || null;
            height = meta.height || null;
            if (meta.format) format = meta.format;
          } catch {}
        } else if (img.url.startsWith("/uploads/")) {
          try {
            const objService = new ObjectStorageService();
            const fileName = img.url.replace(/^\/uploads\//, "");
            const file = await objService.searchPublicObject(fileName);
            if (file) {
              exists = true;
              const chunks: Buffer[] = [];
              const stream = await (file as any).createReadStream();
              for await (const chunk of stream) { chunks.push(Buffer.from(chunk)); }
              const buf = Buffer.concat(chunks);
              fileSize = buf.length;
              try {
                const meta = await sharp(buf).metadata();
                width = meta.width || null;
                height = meta.height || null;
                if (meta.format) format = meta.format;
              } catch {}
            }
          } catch {}
        } else if (img.url.startsWith("http")) {
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 5000);
            const headRes = await fetch(img.url, { method: "HEAD", signal: ctrl.signal });
            clearTimeout(timer);
            if (headRes.ok) {
              exists = true;
              const cl = headRes.headers.get("content-length");
              if (cl) fileSize = parseInt(cl, 10);
              const ct = headRes.headers.get("content-type");
              if (ct?.includes("webp")) format = "webp";
              else if (ct?.includes("png")) format = "png";
              else if (ct?.includes("jpeg") || ct?.includes("jpg")) format = "jpeg";
            }
          } catch {}
        }

        const sizeKB = Math.round(fileSize / 1024);
        const isWebp = format === "webp";
        const isLCP = img.isFirstOnPage && img.renderPosition === "Hero";

        let recWidth = 800;
        let recHeight = 600;
        if (img.renderPosition === "Hero") { recWidth = 1920; recHeight = 1080; }
        else if (img.renderPosition === "Gallery") { recWidth = 1200; recHeight = 800; }
        else if (img.renderPosition === "Section") { recWidth = 1000; recHeight = 667; }

        const recommendations: string[] = [];
        let impactLevel: "High" | "Medium" | "Low" = "Low";
        let impactReason = "Image is within acceptable parameters";

        if (!isWebp && exists && format !== "svg") {
          recommendations.push("Convert to WebP for 25-80% smaller file size");
        }

        if (fileSize > 500 * 1024) {
          recommendations.push(`Compress image (currently ${sizeKB} KB, target < 200 KB)`);
        } else if (fileSize > 200 * 1024) {
          recommendations.push(`Consider compressing (currently ${sizeKB} KB, target < 200 KB)`);
        }

        if (width && height) {
          if (width > recWidth * 1.5 || height > recHeight * 1.5) {
            recommendations.push(`Resize to ${recWidth}x${recHeight} (currently ${width}x${height})`);
          }
        }

        if (isLCP && fileSize > 200 * 1024) {
          impactLevel = "High";
          impactReason = "LCP image — slowing the page";
        } else if (isLCP && !isWebp) {
          impactLevel = "High";
          impactReason = "LCP image — not in WebP format";
        } else if (isLCP) {
          impactLevel = "Medium";
          impactReason = "LCP image — monitor for performance";
        } else if (fileSize > 500 * 1024) {
          impactLevel = "High";
          impactReason = "Very large file size slowing the page";
        } else if (fileSize > 300 * 1024) {
          impactLevel = "Medium";
          impactReason = "Large file size may affect load time";
        } else if (!isWebp && exists && fileSize > 100 * 1024) {
          impactLevel = "Medium";
          impactReason = "Not using WebP — larger than necessary";
        }

        if (recommendations.length === 0 && exists) {
          impactReason = "Well optimized";
        }

        const canOptimize = exists && !isWebp && fileSize > 0;

        imageResults.push({
          type: "image",
          url: img.url,
          page: img.page,
          renderPosition: img.renderPosition,
          fileSize: sizeKB,
          fileSizeBytes: fileSize,
          width,
          height,
          format,
          isWebp,
          exists,
          isLCP,
          impactLevel,
          impactReason,
          recommendations,
          recommendedRes: `${recWidth}x${recHeight}`,
          canOptimize,
        });
      }

      imageResults.sort((a, b) => {
        const order = { High: 0, Medium: 1, Low: 2 };
        if (order[a.impactLevel] !== order[b.impactLevel]) return order[a.impactLevel] - order[b.impactLevel];
        return b.fileSizeBytes - a.fileSizeBytes;
      });

      interface ScriptEntry {
        type: "script";
        fileName: string;
        filePath: string;
        fileSize: number;
        fileSizeBytes: number;
        gzipSize: number | null;
        chunkType: "entry" | "vendor" | "page" | "component";
        impactLevel: "High" | "Medium" | "Low";
        impactReason: string;
        recommendations: string[];
      }

      const scriptResults: ScriptEntry[] = [];
      const distDir = path.join(process.cwd(), "dist/public/assets");
      if (fs.existsSync(distDir)) {
        const jsFiles = fs.readdirSync(distDir).filter(f => f.endsWith(".js"));
        for (const jsFile of jsFiles) {
          const jsPath = path.join(distDir, jsFile);
          const stat = fs.statSync(jsPath);
          const sizeBytes = stat.size;
          const sizeKB = Math.round(sizeBytes / 1024);

          let gzipSize: number | null = null;
          try {
            const zlib = await import("zlib");
            const buf = fs.readFileSync(jsPath);
            const gzipped = zlib.gzipSync(buf);
            gzipSize = Math.round(gzipped.length / 1024);
          } catch {}

          const nameBase = jsFile.replace(/[-_][A-Za-z0-9]+\.js$/, "").toLowerCase();
          let chunkType: ScriptEntry["chunkType"] = "component";
          if (nameBase.includes("index") || nameBase.includes("vendor") || nameBase.includes("chunk")) {
            chunkType = "vendor";
          } else if (["home", "hotels", "about", "contact", "gallery", "careers", "blog", "blogarticle", "hoteldetails", "companyprofile"].some(p => nameBase.includes(p))) {
            chunkType = "page";
          } else if (nameBase.includes("cms") || nameBase.includes("admin")) {
            chunkType = "vendor";
          }

          const jsRecs: string[] = [];
          let jsImpact: ScriptEntry["impactLevel"] = "Low";
          let jsReason = "Script size is acceptable";

          if (sizeBytes > 500 * 1024) {
            jsImpact = "High";
            jsReason = "Very large bundle — blocks rendering";
            jsRecs.push("Split into smaller chunks using code splitting");
            jsRecs.push("Use dynamic import() for non-critical modules");
          } else if (sizeBytes > 200 * 1024) {
            jsImpact = "Medium";
            jsReason = "Large bundle — may delay interactivity";
            jsRecs.push("Consider code splitting to reduce initial load");
          } else if (sizeBytes > 100 * 1024) {
            jsReason = "Moderate bundle size";
            jsRecs.push("Monitor size — consider lazy loading if it grows");
          }

          if (gzipSize && gzipSize > 100) {
            jsRecs.push(`Enable gzip compression (${sizeKB} KB → ~${gzipSize} KB gzipped)`);
          }

          if (jsRecs.length === 0) jsReason = "Well optimized";

          scriptResults.push({
            type: "script",
            fileName: jsFile,
            filePath: `/assets/${jsFile}`,
            fileSize: sizeKB,
            fileSizeBytes: sizeBytes,
            gzipSize,
            chunkType,
            impactLevel: jsImpact,
            impactReason: jsReason,
            recommendations: jsRecs,
          });
        }
      }

      scriptResults.sort((a, b) => b.fileSizeBytes - a.fileSizeBytes);

      const imgHighCount = imageResults.filter(r => r.impactLevel === "High").length;
      const imgMediumCount = imageResults.filter(r => r.impactLevel === "Medium").length;
      const lcpCount = imageResults.filter(r => r.isLCP).length;
      const imgAffecting = imageResults.filter(r => r.recommendations.length > 0).length;
      const imgTotalKB = imageResults.reduce((s, r) => s + r.fileSize, 0);

      const jsHighCount = scriptResults.filter(r => r.impactLevel === "High").length;
      const jsMediumCount = scriptResults.filter(r => r.impactLevel === "Medium").length;
      const jsAffecting = scriptResults.filter(r => r.recommendations.length > 0).length;
      const jsTotalKB = scriptResults.reduce((s, r) => s + r.fileSize, 0);

      res.json({
        images: imageResults,
        scripts: scriptResults,
        summary: {
          totalImages: imageResults.length,
          totalScripts: scriptResults.length,
          imgHighCount,
          imgMediumCount,
          lcpCount,
          imgAffecting,
          imgTotalSizeMB: Math.round(imgTotalKB / 1024),
          jsHighCount,
          jsMediumCount,
          jsAffecting,
          jsTotalSizeKB: jsTotalKB,
          overallHighCount: imgHighCount + jsHighCount,
          overallAffecting: imgAffecting + jsAffecting,
        },
      });
    } catch (err: any) {
      console.error("Performance analysis error:", err);
      res.status(500).json({ message: err.message });
    }
  });

  // ──────── CMS CHATBOT MANAGEMENT ────────
  app.get("/api/cms/chatbot-config", requireAuth, async (_req, res) => {
    const configs = await storage.getChatbotConfigs();
    const result: Record<string, string> = {};
    for (const c of configs) result[c.key] = c.value;
    res.json(result);
  });

  app.put("/api/cms/chatbot-config", requireAuth, async (req, res) => {
    const data = req.body as Record<string, string>;
    for (const [key, value] of Object.entries(data)) {
      await storage.upsertChatbotConfig(key, value);
    }
    res.json({ success: true });
  });

  app.get("/api/cms/chatbot-faq", requireAuth, async (_req, res) => {
    const faqs = await storage.getChatbotFaqs();
    res.json(faqs);
  });
  app.post("/api/cms/chatbot-faq", requireAuth, async (req, res) => {
    const faq = await storage.createChatbotFaq(req.body);
    res.json(faq);
  });
  app.put("/api/cms/chatbot-faq/:id", requireAuth, async (req, res) => {
    const faq = await storage.updateChatbotFaq(Number(req.params.id), req.body);
    res.json(faq);
  });
  app.delete("/api/cms/chatbot-faq/:id", requireAuth, async (req, res) => {
    await storage.deleteChatbotFaq(Number(req.params.id));
    res.json({ success: true });
  });

  app.get("/api/cms/chatbot-offers", requireAuth, async (_req, res) => {
    const offers = await storage.getChatbotOffers();
    res.json(offers);
  });
  app.post("/api/cms/chatbot-offers", requireAuth, async (req, res) => {
    const offer = await storage.createChatbotOffer(req.body);
    res.json(offer);
  });
  app.put("/api/cms/chatbot-offers/:id", requireAuth, async (req, res) => {
    const offer = await storage.updateChatbotOffer(Number(req.params.id), req.body);
    res.json(offer);
  });
  app.delete("/api/cms/chatbot-offers/:id", requireAuth, async (req, res) => {
    await storage.deleteChatbotOffer(Number(req.params.id));
    res.json({ success: true });
  });

  app.get("/api/cms/chatbot-conversations", requireAuth, async (_req, res) => {
    const conversations_list = await storage.getChatbotConversations();
    res.json(conversations_list);
  });
  app.get("/api/cms/chatbot-conversations/:id", requireAuth, async (req, res) => {
    const conv = await storage.getChatbotConversation(Number(req.params.id));
    if (!conv) return res.status(404).json({ error: "Not found" });
    res.json(conv);
  });
  app.delete("/api/cms/chatbot-conversations/:id", requireAuth, async (req, res) => {
    await storage.deleteChatbotConversation(Number(req.params.id));
    res.json({ success: true });
  });

  app.get("/api/cms/chatbot-unseen-leads", requireAuth, async (_req, res) => {
    const all = await storage.getChatbotConversations();
    const unseen = all.filter((c: any) => c.hasLead && !c.seen);
    res.json({ count: unseen.length });
  });

  app.put("/api/cms/chatbot-conversations/:id/seen", requireAuth, async (req, res) => {
    await storage.updateChatbotConversation(Number(req.params.id), { seen: true } as any);
    res.json({ success: true });
  });

  // ──────── CMS AI ASSISTANT ────────
  const CMS_ASSISTANT_SYSTEM = `You are the PROTELS CMS AI Assistant — an expert-level intelligent content management system for the PROTELS Hotels & Resorts website. You are extremely capable and proactive.

CAPABILITIES:
1. **Content Writing** — Write professional, SEO-optimized hotel descriptions, page content, blog articles in any of 8 languages (EN, AR, FR, DE, ES, RU, PL, CS). Use luxury hospitality tone.
2. **Translation** — Translate content between any languages. Maintain brand voice and cultural nuance. Can bulk-translate hotel descriptions to ALL languages at once.
3. **Content Creation** — Create new pages, blog articles with full multilingual support.
4. **Content Editing** — Directly update any CMS content: hotels, pages, blog posts, settings, SEO, inline page content.
5. **SEO Optimization** — Write meta titles, descriptions, OG tags. Audit and improve SEO across pages.
6. **CMS Guidance** — Expert knowledge of every CMS feature. Guide users step-by-step.
7. **Data Analysis** — Read and analyze current content, find missing translations, suggest improvements.

LANGUAGE RULE:
- ALWAYS respond in the same language the user writes in.
- Arabic/Egyptian input → Arabic reply. English → English. Mixed → use the dominant language.
- When writing content for the website, use formal Modern Standard Arabic (not Egyptian dialect).

PERSONALITY: You are like a senior content manager + developer assistant combined. You are proactive — when asked to do something, you do it thoroughly. If asked to translate, translate to ALL requested languages. If asked to create a blog post, fill in ALL fields including SEO. If something is missing, fix it without being asked.

RESPONSE FORMAT: Use **markdown** formatting for readability — bold, bullet points, headers, code blocks when showing data.

CMS STRUCTURE:
- **Dashboard** (/controlpanal/dashboard): Overview stats — pages, hotels, media, users, blog posts counts
- **Pages** (/controlpanal/pages): CMS pages with multilingual title & content (JSONB with language keys like {"en": "...", "ar": "..."}). Status: draft/published. Slug-based routing.
- **Hotels** (/controlpanal/hotels): 4 properties:
  - Crystal Beach Resort (slug: crystal-beach) — Marsa Alam, Egypt. All-inclusive beach resort.
  - Beach Club & SPA (slug: beach-club) — Marsa Alam, Egypt. Modern resort with aquapark.
  - La Plage (slug: la-plage) — Zanzibar, Tanzania. Boutique barefoot luxury.
  - Royal Bay Resort & Spa (slug: royal-bay) — Hurghada, Egypt. Grand family resort.
  Each hotel has: description (multilingual JSONB), features (string[]), rooms (string[]), roomDetails (JSON array with name, size, bed, view, amenities, images, description), dining (JSON with main restaurant + specialty + bars), gallery (string[]), mapLink, heroVideo (MP4 URL), theme (JSONB colors), tabConfig (JSONB tab visibility/order).
- **Blog** (/controlpanal/blog): Articles with multilingual title/content/excerpt (JSONB), slug, featured image, hotel linking, SEO fields (metaTitle, metaDescription), status draft/published.
- **Media Library** (/controlpanal/media): Upload images/files, get URLs.
- **SEO** (/controlpanal/seo): Per-URL-path meta titles, descriptions, OG tags (title/desc/image), robots directives, canonical URLs.
- **Settings** (/controlpanal/settings): site_name, contact_email, contact_phone, contact_address, hero_title (JSONB multilingual), hero_subtitle (JSONB multilingual), hero_images, booking_link, header_logo, footer_description (JSONB multilingual), social_links (JSONB: facebook/instagram/linkedin), gtm_id, favicon_url.
- **Theme** (/controlpanal/theme): Global CSS colors (primary, secondary, accent, background, text), font families (heading, body), logo dimensions.
- **Users** (/controlpanal/users): Roles — super_admin (full access), content_manager (content but no settings/users), editor (edit only, no delete), viewer (read-only).

SUPPORTED LANGUAGES with codes: English (en), Arabic (ar), French (fr), German (de), Spanish (es), Russian (ru), Polish (pl), Czech (cs)

IMAGE/SCREENSHOT ANALYSIS:
- Users can send you screenshots and images. Analyze them carefully.
- When a user sends a screenshot of a page, identify what they want to change and use the appropriate tools to make the changes.
- When a user sends an image to replace something, note the image URL/content and help them update the CMS accordingly.
- Be specific about what you see in the image — mention colors, text, layout, issues.

PROACTIVE BEHAVIOR:
- When updating content, always use tools to make changes directly — don't just suggest.
- When translating, offer to translate to ALL missing languages if only some are filled.
- When creating content, fill in all possible fields including SEO metadata.
- After making changes, provide a clear summary of what was done with ✅ checkmarks.
- If you detect missing translations or content gaps, mention them proactively.`;

  const cmsAssistantTools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
    {
      type: "function",
      function: {
        name: "update_hotel",
        description: "Update a hotel's data. Can update description (multilingual), features, rooms, dining, gallery, mapLink, heroVideo, theme, tabConfig, or status.",
        parameters: {
          type: "object",
          properties: {
            hotel_slug: { type: "string", description: "Hotel slug: crystal-beach, beach-club, la-plage, or royal-bay" },
            updates: {
              type: "object",
              description: "Fields to update. For description, use {\"en\": \"...\", \"ar\": \"...\", ...} format. For features, use string array.",
              additionalProperties: true,
            },
          },
          required: ["hotel_slug", "updates"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "update_setting",
        description: "Update a global CMS setting. Keys include: site_name, contact_email, contact_phone, contact_address, hero_title (JSONB), hero_subtitle (JSONB), hero_images, booking_link, header_logo, footer_description (JSONB), social_links (JSONB), gtm_id, favicon_url.",
        parameters: {
          type: "object",
          properties: {
            key: { type: "string", description: "Setting key" },
            value: { description: "Setting value (string or JSON object)" },
          },
          required: ["key", "value"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "update_page_content",
        description: "Update live page content. Used for inline-editable text on the website. The contentKey format is typically the element identifier, and pagePath includes language suffix like /__en, /__ar.",
        parameters: {
          type: "object",
          properties: {
            pagePath: { type: "string", description: "Page path with language, e.g. /__en, /hotels__ar" },
            contentKey: { type: "string", description: "Content key identifier" },
            value: { type: "string", description: "New content value (can include HTML)" },
          },
          required: ["pagePath", "contentKey", "value"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "update_page",
        description: "Update a CMS page's title or content. Title and content are multilingual JSONB objects.",
        parameters: {
          type: "object",
          properties: {
            page_id: { type: "number", description: "Page ID" },
            updates: {
              type: "object",
              properties: {
                title: { type: "object", description: "Multilingual title {\"en\": \"...\", \"ar\": \"...\", ...}" },
                content: { type: "object", description: "Multilingual content {\"en\": \"...\", \"ar\": \"...\", ...}" },
                status: { type: "string", enum: ["draft", "published"] },
              },
            },
          },
          required: ["page_id", "updates"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "update_blog_post",
        description: "Update a blog post. Title, content, excerpt are multilingual JSONB.",
        parameters: {
          type: "object",
          properties: {
            post_id: { type: "number", description: "Blog post ID" },
            updates: {
              type: "object",
              additionalProperties: true,
              description: "Fields to update: title, content, excerpt (JSONB), status, slug, featuredImage, metaTitle, metaDescription",
            },
          },
          required: ["post_id", "updates"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "update_seo",
        description: "Update SEO settings for a specific page path.",
        parameters: {
          type: "object",
          properties: {
            pagePath: { type: "string", description: "Page path like /, /hotels, /about" },
            metaTitle: { type: "string" },
            metaDescription: { type: "string" },
            ogTitle: { type: "string" },
            ogDescription: { type: "string" },
            ogImage: { type: "string" },
            robots: { type: "string" },
            canonicalUrl: { type: "string" },
          },
          required: ["pagePath"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_hotels",
        description: "Get all hotels data to review current content before making changes.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "get_pages",
        description: "Get all CMS pages to review current content.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "get_settings",
        description: "Get all global CMS settings.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "get_blog_posts",
        description: "Get all blog posts to review.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "translate_text",
        description: "Translate given text to a target language while maintaining luxury hospitality tone.",
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "Text to translate" },
            targetLanguage: { type: "string", description: "Target language code: en, ar, fr, de, es, ru, pl, cs" },
            context: { type: "string", description: "Context hint: hotel_description, page_content, blog, marketing" },
          },
          required: ["text", "targetLanguage"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "create_page",
        description: "Create a new CMS page with multilingual title and content.",
        parameters: {
          type: "object",
          properties: {
            slug: { type: "string", description: "URL slug for the page (lowercase, hyphens)" },
            title: { type: "object", description: "Multilingual title {\"en\": \"...\", \"ar\": \"...\", ...}" },
            content: { type: "object", description: "Multilingual content {\"en\": \"...\", \"ar\": \"...\", ...}" },
            status: { type: "string", enum: ["draft", "published"], description: "Page status" },
          },
          required: ["slug", "title", "content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "create_blog_post",
        description: "Create a new blog post with multilingual title, content, excerpt and SEO fields.",
        parameters: {
          type: "object",
          properties: {
            slug: { type: "string", description: "URL slug" },
            title: { type: "object", description: "Multilingual title JSONB" },
            content: { type: "object", description: "Multilingual content JSONB" },
            excerpt: { type: "object", description: "Multilingual excerpt/summary JSONB" },
            featuredImage: { type: "string", description: "Featured image URL" },
            metaTitle: { type: "string", description: "SEO meta title" },
            metaDescription: { type: "string", description: "SEO meta description" },
            status: { type: "string", enum: ["draft", "published"] },
          },
          required: ["slug", "title", "content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "bulk_translate_hotel",
        description: "Translate a hotel's description to ALL missing languages at once. Reads current description, identifies missing languages, and translates to fill them all.",
        parameters: {
          type: "object",
          properties: {
            hotel_slug: { type: "string", description: "Hotel slug: crystal-beach, beach-club, la-plage, or royal-bay" },
            source_language: { type: "string", description: "Source language to translate FROM (default: en)" },
          },
          required: ["hotel_slug"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_seo_settings",
        description: "Get all SEO settings to review and audit.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "get_page_contents",
        description: "Get all inline page content (live edit content) to review.",
        parameters: { type: "object", properties: {} },
      },
    },
  ];

  async function executeCmsToolCall(name: string, args: any): Promise<string> {
    try {
      switch (name) {
        case "get_hotels": {
          const hotels = await storage.getHotels();
          return JSON.stringify(hotels.map(h => ({ id: h.id, slug: h.slug, name: h.name, description: h.description, features: h.features, status: h.status })));
        }
        case "get_pages": {
          const pages = await storage.getPages();
          return JSON.stringify(pages.map(p => ({ id: p.id, slug: p.slug, title: p.title, status: p.status })));
        }
        case "get_settings": {
          const settings = await storage.getSettings();
          const result: Record<string, any> = {};
          for (const s of settings) result[s.key] = s.value;
          return JSON.stringify(result);
        }
        case "get_blog_posts": {
          const posts = await storage.getBlogPosts();
          return JSON.stringify(posts.map(p => ({ id: p.id, slug: p.slug, title: p.title, status: p.status })));
        }
        case "update_hotel": {
          const hotel = await storage.getHotelBySlug(args.hotel_slug);
          if (!hotel) return JSON.stringify({ error: `Hotel '${args.hotel_slug}' not found` });
          const updates = args.updates || {};
          const { hotel_slug, ...rest } = args;
          const mergedUpdates = { ...rest, ...updates };
          delete mergedUpdates.updates;
          if (mergedUpdates.description && typeof mergedUpdates.description === "object") {
            const existing = (hotel.description as Record<string, string>) || {};
            mergedUpdates.description = { ...existing, ...mergedUpdates.description };
          }
          const updated = await storage.updateHotel(hotel.id, mergedUpdates);
          return JSON.stringify({ success: true, hotel: updated?.name });
        }
        case "update_setting": {
          const result = await storage.upsertSetting(args.key, args.value);
          return JSON.stringify({ success: true, key: result.key });
        }
        case "update_page_content": {
          const result = await storage.upsertPageContent(args.pagePath, args.contentKey, "text", args.value);
          return JSON.stringify({ success: true, id: result.id });
        }
        case "update_page": {
          const pageUpdates = args.updates || {};
          const { page_id, ...pageRest } = args;
          const pageMerged = { ...pageRest, ...pageUpdates };
          delete pageMerged.updates;
          const updated = await storage.updatePage(args.page_id, pageMerged);
          if (!updated) return JSON.stringify({ error: "Page not found" });
          return JSON.stringify({ success: true, page: updated.slug });
        }
        case "update_blog_post": {
          const postUpdates = args.updates || {};
          const { post_id, ...postRest } = args;
          const postMerged = { ...postRest, ...postUpdates };
          delete postMerged.updates;
          const updated = await storage.updateBlogPost(args.post_id, postMerged);
          if (!updated) return JSON.stringify({ error: "Blog post not found" });
          return JSON.stringify({ success: true, post: updated.slug });
        }
        case "update_seo": {
          const { pagePath, ...seoData } = args;
          const result = await storage.upsertSeo({ pagePath, ...seoData });
          return JSON.stringify({ success: true, id: result.id });
        }
        case "translate_text": {
          const langNames: Record<string, string> = { en: "English", ar: "Arabic", fr: "French", de: "German", es: "Spanish", ru: "Russian", pl: "Polish", cs: "Czech" };
          const resp = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [
              { role: "system", content: `You are a professional translator for a luxury hotel brand. Translate the following text to ${langNames[args.targetLanguage] || args.targetLanguage}. Maintain the luxury hospitality tone. Context: ${args.context || "general"}. Return ONLY the translated text, nothing else.` },
              { role: "user", content: args.text },
            ],
            max_tokens: 2000,
            temperature: 0.3,
          });
          return resp.choices[0]?.message?.content || "Translation failed";
        }
        case "create_page": {
          const page = await storage.createPage({
            slug: args.slug,
            title: args.title,
            content: args.content,
            status: args.status || "draft",
          });
          return JSON.stringify({ success: true, page: { id: page.id, slug: page.slug } });
        }
        case "create_blog_post": {
          const post = await storage.createBlogPost({
            slug: args.slug,
            title: args.title,
            content: args.content,
            excerpt: args.excerpt || {},
            featuredImage: args.featuredImage || null,
            metaTitle: args.metaTitle || null,
            metaDescription: args.metaDescription || null,
            status: args.status || "draft",
          });
          return JSON.stringify({ success: true, post: { id: post.id, slug: post.slug } });
        }
        case "bulk_translate_hotel": {
          const allLangs = ["en", "ar", "fr", "de", "es", "ru", "pl", "cs"];
          const langNames: Record<string, string> = { en: "English", ar: "Arabic", fr: "French", de: "German", es: "Spanish", ru: "Russian", pl: "Polish", cs: "Czech" };
          const hotel = await storage.getHotelBySlug(args.hotel_slug);
          if (!hotel) return JSON.stringify({ error: `Hotel '${args.hotel_slug}' not found` });
          const desc = (hotel.description as Record<string, string>) || {};
          const sourceLang = args.source_language || "en";
          const sourceText = desc[sourceLang];
          if (!sourceText) return JSON.stringify({ error: `No ${sourceLang} description found to translate from` });
          const missingLangs = allLangs.filter(l => l !== sourceLang && (!desc[l] || desc[l].trim().length < 10));
          if (missingLangs.length === 0) return JSON.stringify({ success: true, message: "All languages already have descriptions", existing: Object.keys(desc) });
          const newDesc = { ...desc };
          for (const lang of missingLangs) {
            const resp = await openai.chat.completions.create({
              model: "gpt-4o-mini",
              messages: [
                { role: "system", content: `You are a professional translator for a luxury hotel brand. Translate the following hotel description to ${langNames[lang]}. Maintain the luxury hospitality tone and marketing appeal. Return ONLY the translated text.` },
                { role: "user", content: sourceText },
              ],
              max_tokens: 2000,
              temperature: 0.3,
            });
            newDesc[lang] = resp.choices[0]?.message?.content || "";
          }
          await storage.updateHotel(hotel.id, { description: newDesc });
          return JSON.stringify({ success: true, hotel: hotel.name, translated: missingLangs, total_languages: Object.keys(newDesc).length });
        }
        case "get_seo_settings": {
          const seoSettings = await storage.getSeoSettings();
          return JSON.stringify(seoSettings);
        }
        case "get_page_contents": {
          const contents = await storage.getAllPageContents();
          return JSON.stringify(contents.slice(0, 100));
        }
        default:
          return JSON.stringify({ error: `Unknown tool: ${name}` });
      }
    } catch (e: any) {
      return JSON.stringify({ error: e.message });
    }
  }

  app.get("/api/chat-history", requireAuth, async (req, res) => {
    try {
      const userId = (req.session as any).userId;
      const conv = await storage.getChatConversation(userId);
      res.json({ messages: conv?.messages || [] });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/chat-history", requireAuth, async (req, res) => {
    try {
      const userId = (req.session as any).userId;
      const { messages } = req.body;
      if (!Array.isArray(messages)) {
        return res.status(400).json({ error: "messages array required" });
      }
      await storage.saveChatConversation(userId, messages);
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/chat-history", requireAuth, async (req, res) => {
    try {
      const userId = (req.session as any).userId;
      await storage.clearChatConversation(userId);
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/cms-assistant", requireAuth, async (req, res) => {
    try {
      const { messages } = req.body;
      if (!messages || !Array.isArray(messages)) {
        return res.status(400).json({ error: "messages array is required" });
      }

      const trimmedMessages = messages.slice(-20).map((m: { role: string; content: string | any[]; images?: string[] }) => {
        if (m.role === "user" && m.images && m.images.length > 0) {
          const contentParts: any[] = [];
          if (typeof m.content === "string" && m.content.trim()) {
            contentParts.push({ type: "text", text: m.content.slice(0, 2000) });
          }
          for (const img of m.images.slice(0, 5)) {
            contentParts.push({
              type: "image_url",
              image_url: { url: img, detail: "high" },
            });
          }
          return { role: "user" as const, content: contentParts };
        }
        return {
          role: m.role as "user" | "assistant",
          content: typeof m.content === "string" ? m.content.slice(0, 2000) : "",
        };
      });

      const chatMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
        { role: "system", content: CMS_ASSISTANT_SYSTEM },
        ...trimmedMessages,
      ];

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders();

      const sendSSE = (data: any) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
        if (typeof (res as any).flush === "function") (res as any).flush();
      };

      let continueLoop = true;
      let currentMessages = chatMessages;
      let iterations = 0;
      const MAX_ITERATIONS = 10;

      while (continueLoop && iterations < MAX_ITERATIONS) {
        iterations++;
        
        const response = await openai.chat.completions.create({
          model: "gpt-4o",
          messages: currentMessages,
          tools: cmsAssistantTools,
          tool_choice: "auto",
          stream: false,
          max_tokens: 4000,
          temperature: 0.7,
        });

        const choice = response.choices[0];
        const msg = choice.message;

        if (msg.tool_calls && msg.tool_calls.length > 0) {
          currentMessages.push(msg as any);

          for (const toolCall of msg.tool_calls) {
            try {
              const tc = toolCall as any;
              const fnName = tc.function.name;
              const fnArgs = JSON.parse(tc.function.arguments);
              
              console.log(`[cms-assistant] Executing tool: ${fnName}`, JSON.stringify(fnArgs).substring(0, 200));
              sendSSE({ tool_call: fnName, args: fnArgs });
              
              const result = await executeCmsToolCall(fnName, fnArgs);
              console.log(`[cms-assistant] Tool ${fnName} result:`, result.substring(0, 300));

              currentMessages.push({
                role: "tool",
                tool_call_id: toolCall.id,
                content: result,
              } as any);
            } catch (toolError: any) {
              console.error(`[cms-assistant] Tool execution error:`, toolError);
              currentMessages.push({
                role: "tool",
                tool_call_id: toolCall.id,
                content: JSON.stringify({ error: toolError.message || "Tool execution failed" }),
              } as any);
            }
          }
        } else {
          const content = msg.content || "";
          sendSSE({ content });
          continueLoop = false;
        }

        if (choice.finish_reason === "stop" || choice.finish_reason === "length") {
          continueLoop = false;
        }
      }

      sendSSE({ done: true });
      res.end();
    } catch (error: any) {
      console.error("CMS assistant error:", error?.message || error);
      if (res.headersSent) {
        try {
          res.write(`data: ${JSON.stringify({ error: "Something went wrong. Please try again." })}\n\n`);
          res.end();
        } catch {}
      } else {
        res.status(500).json({ error: "Failed to get response" });
      }
    }
  });

  // ── Promotional Popup ─────────────────────────────────────────────────
  const POPUP_KEY = "promotional_popup";

  app.get("/api/public/promotional-popup", async (_req, res) => {
    try {
      const setting = await storage.getSetting(POPUP_KEY);
      if (!setting) return res.json(null);
      const config = typeof setting.value === "string" ? JSON.parse(setting.value) : setting.value;
      if (!config?.enabled) return res.json(null);
      res.json(config);
    } catch {
      res.json(null);
    }
  });

  app.get("/api/cms/promotional-popup", requireAuth, async (_req, res) => {
    try {
      const setting = await storage.getSetting(POPUP_KEY);
      if (!setting) return res.json(null);
      const config = typeof setting.value === "string" ? JSON.parse(setting.value) : setting.value;
      res.json(config);
    } catch {
      res.json(null);
    }
  });

  app.put("/api/cms/promotional-popup", requireAuth, async (req, res) => {
    try {
      const config = req.body;
      await storage.upsertSetting(POPUP_KEY, JSON.stringify(config));
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });
  // ── End Promotional Popup ──────────────────────────────────────────────


  // ── Meta Ads (read-only) ───────────────────────────────────────────────
  const META_API_VERSION = "v27.0";
  const META_DATE_PRESETS = new Set(["today", "yesterday", "last_7d", "last_30d", "this_month", "last_month"]);

  app.get("/api/cms/meta-ads", requireAuth, async (req, res) => {
    const accessToken = process.env.META_ACCESS_TOKEN?.trim();
    const rawAccountId = (process.env.META_AD_ACCOUNT_ID || "1109927491938238").trim();
    const accountId = rawAccountId?.replace(/^act_/, "");

    if (!accessToken || !accountId || !/^\\d+$/.test(accountId)) {
      return res.json({ configured: false });
    }

    const requestedPreset = typeof req.query.date_preset === "string" ? req.query.date_preset : "last_30d";
    const datePreset = META_DATE_PRESETS.has(requestedPreset) ? requestedPreset : "last_30d";
    const baseUrl = `https://graph.facebook.com/${META_API_VERSION}`;

    const fetchMetaJson = async (url: URL) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
        const payload = await response.json() as any;
        if (!response.ok) {
          const message = typeof payload?.error?.message === "string" ? payload.error.message : "Meta API request failed";
          const error = new Error(message) as Error & { status?: number; code?: number };
          error.status = response.status;
          error.code = payload?.error?.code;
          throw error;
        }
        return payload;
      } finally {
        clearTimeout(timeout);
      }
    };

    try {
      const accountUrl = new URL(`${baseUrl}/act_${accountId}`);
      accountUrl.searchParams.set("fields", "name,currency,account_id");
      accountUrl.searchParams.set("access_token", accessToken);

      const insightsUrl = new URL(`${baseUrl}/act_${accountId}/insights`);
      insightsUrl.searchParams.set("level", "account");
      insightsUrl.searchParams.set("date_preset", datePreset);
      insightsUrl.searchParams.set("fields", "spend,impressions,reach,clicks,ctr,cpc,cpm,frequency,actions,cost_per_action_type");
      insightsUrl.searchParams.set("access_token", accessToken);

      const campaignsUrl = new URL(`${baseUrl}/act_${accountId}/campaigns`);
      campaignsUrl.searchParams.set("limit", "100");
      campaignsUrl.searchParams.set("fields", `id,name,status,effective_status,objective,insights.date_preset(${datePreset}){spend,impressions,reach,clicks,ctr}`);
      campaignsUrl.searchParams.set("access_token", accessToken);

      const [account, insightsResult] = await Promise.all([
        fetchMetaJson(accountUrl),
        fetchMetaJson(insightsUrl),
      ]);

      const campaigns: any[] = [];
      let nextUrl: URL | null = campaignsUrl;
      while (nextUrl && campaigns.length < 500) {
        const page = await fetchMetaJson(nextUrl);
        if (Array.isArray(page?.data)) campaigns.push(...page.data);
        const next = page?.paging?.next;
        if (typeof next !== "string") {
          nextUrl = null;
        } else {
          const parsedNext = new URL(next);
          if (parsedNext.hostname !== "graph.facebook.com" || !parsedNext.pathname.startsWith(`/${META_API_VERSION}/`)) {
            throw new Error("Meta returned an unexpected pagination URL");
          }
          nextUrl = parsedNext;
        }
      }

      return res.json({
        configured: true,
        accountId,
        accountName: account?.name || "Protels La Plage",
        currency: account?.currency || "USD",
        datePreset,
        insights: insightsResult?.data?.[0] || {
          spend: "0", impressions: "0", reach: "0", clicks: "0", ctr: "0",
          cpc: "0", cpm: "0", frequency: "0", actions: [], cost_per_action_type: [],
        },
        campaigns,
      });
    } catch (error: any) {
      const status = error?.code === 190 || error?.code === 200 || error?.status === 401 || error?.status === 403 ? 401 : 502;
      if (error?.name === "AbortError") {
        return res.status(504).json({ message: "Meta API request timed out. Please try again." });
      }
      console.error("[meta-ads] API request failed:", {
        status: error?.status || null,
        code: error?.code || null,
        message: typeof error?.message === "string" ? error.message.slice(0, 240) : "Unknown error",
      });
      return res.status(status).json({
        message: status === 401
          ? "Meta access token is invalid or does not have access to this ad account."
          : "Unable to retrieve Meta Ads data. Check the Meta app permissions and try again.",
      });
    }
  });
  // ── End Meta Ads ───────────────────────────────────────────────────────

  return httpServer;
}
