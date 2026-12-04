import { Router } from "express";
import prisma from "../../lib/prisma.js";
import { revokeAppToken, tokenView } from "../../lib/appTokens.js";

// Admin: every user's app sign-ins (AJBrowser). Mounted at /api/admin/app-tokens (admin only).
const router = Router();

// GET / - all app tokens, live ones first
router.get("/", async (req, res) => {
  try {
    const tokens = await prisma.appToken.findMany({
      include: { user: { select: { username: true } } },
      orderBy: [{ revokedAt: "asc" }, { lastUsedAt: "desc" }],
    });
    res.json(tokens.map(tokenView));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /:id - revoke a token; its VPN configs are removed too
router.delete("/:id", async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });
    const appToken = await prisma.appToken.findUnique({ where: { id } });
    if (!appToken) return res.status(404).json({ error: "Not found" });
    res.json({ success: true, ...(await revokeAppToken(appToken, req.app.get("io"))) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
