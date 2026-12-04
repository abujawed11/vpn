import { Router } from "express";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import prisma from "../lib/prisma.js";
import { authenticateToken } from "../middleware/auth.js";
import {
  newToken,
  hashToken,
  allocateDeviceName,
  compareVersions,
  revokeAppToken,
  tokenView,
} from "../lib/appTokens.js";

const router = Router();

const APP_CLIENT_TYPES = ["ajbrowser"];

// Printable, single-line, at most `max` characters (for labels an app sends about itself)
const cleanText = (v, max) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) || null : null;

// POST /api/auth/signup
router.post("/signup", async (req, res) => {
  try {
    const { email, username, password, confirmPassword } = req.body;

    // Validation
    if (!email || !username || !password || !confirmPassword) {
      return res.status(400).json({ error: "All fields are required" });
    }

    if (password !== confirmPassword) {
      return res.status(400).json({ error: "Passwords do not match" });
    }

    if (password.length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters" });
    }

    // Check if user already exists
    const existingUser = await prisma.user.findFirst({
      where: {
        OR: [{ email }, { username }],
      },
    });

    if (existingUser) {
      if (existingUser.email === email) {
        return res.status(409).json({ error: "Email already registered" });
      }
      return res.status(409).json({ error: "Username already taken" });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const user = await prisma.user.create({
      data: {
        email,
        username,
        password: hashedPassword,
      },
    });

    // Generate JWT
    const token = jwt.sign(
      { userId: user.id, username: user.username, role: user.role || "user" },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.status(201).json({
      message: "User created successfully",
      token,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        role: user.role || "user",
      },
    });
  } catch (err) {
    console.error("Signup error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/auth/login
router.post("/login", async (req, res) => {
  try {
    const { username, password } = req.body;

    // Validation
    if (!username || !password) {
      return res.status(400).json({ error: "Username and password are required" });
    }

    // Find user
    const user = await prisma.user.findUnique({
      where: { username },
    });

    if (!user) {
      return res.status(401).json({ error: "Invalid username or password" });
    }

    // Verify password
    const validPassword = await bcrypt.compare(password, user.password);

    if (!validPassword) {
      return res.status(401).json({ error: "Invalid username or password" });
    }

    // Generate JWT
    const token = jwt.sign(
      { userId: user.id, username: user.username, role: user.role || "user" },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({
      message: "Login successful",
      token,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        role: user.role || "user",
      },
    });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/auth/device-login - sign in an app (AJBrowser) and get a long-lived app token for /api/app/*
// Body: { username, password, clientType: "ajbrowser", label?: "DESKTOP-1", appVersion?: "1.4.0" }
// The token is returned only here, once; the app must store it safely (AJBrowser: DPAPI).
router.post("/device-login", async (req, res) => {
  try {
    const { username, password } = req.body ?? {};
    const clientType = req.body?.clientType ?? "ajbrowser";
    const label = cleanText(req.body?.label, 100);
    const appVersion = cleanText(req.body?.appVersion, 30);

    if (!username || !password) {
      return res.status(400).json({ error: "Username and password are required" });
    }
    if (!APP_CLIENT_TYPES.includes(clientType)) {
      return res.status(400).json({ error: "Invalid clientType" });
    }
    const minVersion = process.env.APP_MIN_VERSION;
    if (minVersion && (!appVersion || compareVersions(appVersion, minVersion) < 0)) {
      return res.status(426).json({ error: `Please update the app (version ${minVersion} or newer is required).`, minVersion });
    }

    const user = await prisma.user.findUnique({ where: { username } });
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({ error: "Invalid username or password" });
    }

    const token = newToken();
    const appToken = await prisma.appToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(token),
        tokenPrefix: token.slice(0, 12),
        clientType,
        deviceName: await allocateDeviceName(user.id),
        label,
        appVersion,
        lastUsedAt: new Date(),
        lastUsedIp: String(req.ip ?? "").slice(0, 64) || null,
      },
    });

    console.log(`App sign-in: ${user.username} on ${clientType} "${label ?? "?"}" -> device ${appToken.deviceName}`);
    res.status(201).json({
      token,
      tokenId: appToken.id,
      deviceName: appToken.deviceName,
      user: { id: user.id, username: user.username, role: user.role || "user" },
    });
  } catch (err) {
    console.error("Device login error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/auth/app-tokens - the signed-in user's app sign-ins (web login token)
router.get("/app-tokens", authenticateToken, async (req, res) => {
  try {
    const tokens = await prisma.appToken.findMany({
      where: { userId: req.user.userId },
      orderBy: [{ revokedAt: "asc" }, { createdAt: "desc" }],
    });
    res.json(tokens.map(tokenView));
  } catch (err) {
    console.error("List app tokens error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// DELETE /api/auth/app-tokens/:id - revoke one of your app sign-ins; its VPN configs are removed too
router.delete("/app-tokens/:id", authenticateToken, async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });
    const appToken = await prisma.appToken.findFirst({ where: { id, userId: req.user.userId } });
    if (!appToken) return res.status(404).json({ error: "Not found" });
    const result = await revokeAppToken(appToken, req.app.get("io"));
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("Revoke app token error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
