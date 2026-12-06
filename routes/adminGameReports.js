// /admin/game-reports - players' reports about online chess games (db/gameReportsRepo.js):
// insults in the game chat and suspected cheating. Tier 0 only: a chat report carries the game's
// chat, which nobody else may read.
//
// A cheating report is not judged here. The server has no room for an engine, so the admin
// downloads the game (or the accused's recent games as one bundle) and runs the local analyser
// (ChessCheatAnalyzer/ at the project root) on it; the export format is lib/chessGameExport.js.
const express = require("express");
const { requireLevel } = require("../middleware/permissions");
const { verifyToken } = require("../middleware/csrf");
const { settingsWriteLimiter } = require("../middleware/rateLimiters");
const adminActionLogsRepo = require("../db/adminActionLogsRepo");
const gameReportsRepo = require("../db/gameReportsRepo");
const chessGamesRepo = require("../db/chessGamesRepo");
const chessExport = require("../lib/chessGameExport");
const gameBansRepo = require("../db/gameBansRepo");
const gameBans = require("../lib/gameBans");

const router = express.Router();
const requireAdmin = requireLevel(0);

// How many of the accused's games go into the "all recent games" bundle: enough for the
// analyser's per-player statistics to mean something, small enough to analyse in one sitting.
const PLAYER_BUNDLE_GAMES = 30;

router.get("/admin/game-reports", requireAdmin, async (req, res, next) => {
  try {
    const status = gameReportsRepo.STATUSES.includes(req.query.status) ? req.query.status : "open";
    const kind = req.query.kind === "chat" || req.query.kind === "cheat" ? req.query.kind : null;
    const before = typeof req.query.before === "string" ? new Date(req.query.before) : null;
    const { rows, hasMore } = await gameReportsRepo.list({ status, kind, before });
    await gameBansRepo.refresh();
    const [games, counts] = await Promise.all([
      chessGamesRepo.getGames(rows.map((r) => r.gameId)),
      gameReportsRepo.countsForAccused(rows.map((r) => r.accusedId)),
    ]);
    const gameById = new Map(games.map((g) => [String(g._id), g]));
    const reports = rows.map((r) => {
      const g = gameById.get(String(r.gameId)) || null;
      return {
        ...r,
        id: String(r._id),
        gameIdStr: String(r.gameId),
        gameFinished: !!(g && g.status === "finished"),
        gamePlies: g && g.sans ? g.sans.length : 0,
        accusedCounts: counts.get(String(r.accusedId)) || { chat: 0, cheat: 0 },
        accusedBans: gameBansRepo.activeFor(r.accusedId),
      };
    });
    const nextBefore = hasMore && rows.length ? new Date(rows[rows.length - 1].createdAt).toISOString() : null;
    res.render("adminGameReports", {
      tab: "game-reports",
      reports,
      filters: { status, kind },
      nextBefore,
      flash: req.query.flash || null,
    });
  } catch (err) {
    next(err);
  }
});

router.post("/admin/game-reports/:id/status", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const oid = chessGamesRepo.toObjectId(req.params.id);
    const status = req.body.status;
    if (!oid || !gameReportsRepo.STATUSES.includes(status)) return res.redirect("/admin/game-reports");
    const report = await gameReportsRepo.getReport(oid);
    if (!report) return res.redirect("/admin/game-reports");
    await gameReportsRepo.resolve(oid, status, req.user);
    await adminActionLogsRepo.logAction({
      admin: req.user,
      action: "gameReport." + status,
      target: report.accusedName || report.accusedId,
      details: `${report.kind} ${String(report.gameId)}`,
    });
    const back = typeof req.body.back === "string" && req.body.back.startsWith("/admin/game-reports") ? req.body.back : "/admin/game-reports";
    res.redirect(back);
  } catch (err) {
    next(err);
  }
});

function sendDownload(res, name, type, body) {
  res.set("Content-Type", type + "; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="${name}"`);
  res.set("Cache-Control", "no-store");
  res.send(body);
}

// One game. ?format=pgn | json (the analyser's bundle with this one game, the reported player
// marked as the suspect when ?report= names a report about it).
router.get("/admin/game-reports/game/:gameId/download", requireAdmin, async (req, res, next) => {
  try {
    const game = await chessGamesRepo.getGame(req.params.gameId);
    if (!game) return next();
    const date = game.startedAt ? new Date(game.startedAt).toISOString().slice(0, 10) : "game";
    const base = chessExport.safeFileName(`chess_${date}_${String(game._id)}`);
    if (req.query.format === "pgn") return sendDownload(res, base + ".pgn", "application/x-chess-pgn", chessExport.toPgn(game));
    let suspect = null;
    let reports = [];
    const reportOid = chessGamesRepo.toObjectId(req.query.report);
    if (reportOid) {
      const report = await gameReportsRepo.getReport(reportOid);
      if (report && String(report.gameId) === String(game._id)) {
        reports = [report];
        const p = (game.players || []).find((x) => String(x.userId) === String(report.accusedId)) || {};
        suspect = { userId: report.accusedId, login: p.login || report.accusedLogin, displayName: p.displayName || report.accusedName };
      }
    }
    const bundle = chessExport.exportBundle({ games: [game], suspect, reports, reportedGameIds: [game._id] });
    sendDownload(res, base + ".json", "application/json", JSON.stringify(bundle, null, 2));
  } catch (err) {
    next(err);
  }
});

// The accused's recent finished games in one bundle, with the reported game(s) among them marked
// - a single game proves little either way; the analyser compares the reported games with the
// player's usual level.
router.get("/admin/game-reports/:id/player-bundle", requireAdmin, async (req, res, next) => {
  try {
    const oid = chessGamesRepo.toObjectId(req.params.id);
    const report = oid ? await gameReportsRepo.getReport(oid) : null;
    if (!report) return next();
    const recent = await chessGamesRepo.recentForUser(report.accusedId, PLAYER_BUNDLE_GAMES);
    // The reported game itself always goes in, even if it is older than the window.
    if (!recent.some((g) => String(g._id) === String(report.gameId))) {
      const g = await chessGamesRepo.getGame(report.gameId);
      if (g && g.status === "finished") recent.push(g);
    }
    const aboutHim = await gameReportsRepo.listForAccused(report.accusedId, "cheat");
    const reportedIds = new Set([String(report.gameId), ...aboutHim.map((r) => String(r.gameId))]);
    const p = (recent.find((g) => String(g._id) === String(report.gameId)) || recent[0] || { players: [] }).players.find(
      (x) => String(x.userId) === String(report.accusedId)
    ) || {};
    const bundle = chessExport.exportBundle({
      games: recent,
      suspect: { userId: report.accusedId, login: p.login || report.accusedLogin, displayName: p.displayName || report.accusedName },
      reports: [report, ...aboutHim.filter((r) => String(r._id) !== String(report._id))],
      reportedGameIds: [...reportedIds],
    });
    const name = chessExport.safeFileName(`chess_player_${p.login || report.accusedId}_${new Date().toISOString().slice(0, 10)}`);
    sendDownload(res, name + ".json", "application/json", JSON.stringify(bundle, null, 2));
  } catch (err) {
    next(err);
  }
});

// --- Bans: no game chat and/or no online play (lib/gameBans.js) ----------------------------------

// Where a ban form sends the admin back to: the page it was on, never anywhere else.
function backTo(req, fallback) {
  const b = typeof req.body.back === "string" ? req.body.back : "";
  return /^\/admin\/game-(reports|bans)(\?|$)/.test(b) ? b.replace(/[?&]flash=[^&]*/g, "") : fallback;
}

function redirectWithFlash(res, url, flash) {
  res.redirect(url + (url.includes("?") ? "&" : "?") + "flash=" + encodeURIComponent(flash));
}

router.get("/admin/game-bans", requireAdmin, async (req, res, next) => {
  try {
    const [activeRows, history] = await Promise.all([gameBansRepo.listActive(), gameBansRepo.listHistory()]);
    res.render("adminGameBans", {
      tab: "game-bans",
      active: activeRows,
      history,
      durations: Object.keys(gameBans.DURATIONS),
      flash: typeof req.query.flash === "string" ? req.query.flash : null,
      query: typeof req.query.q === "string" ? req.query.q : "",
    });
  } catch (err) {
    next(err);
  }
});

// From a report (reportId: the accused of that report) or from the panel (player: a login,
// display name or id of somebody who has played online chess).
router.post("/admin/game-bans", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const parsed = gameBans.parseBanForm(req.body);
    const fallback = "/admin/game-bans";
    if (!parsed.ok) return redirectWithFlash(res, backTo(req, fallback), parsed.error);
    let target = null;
    let reportId = null;
    const reportOid = chessGamesRepo.toObjectId(req.body.reportId);
    if (reportOid) {
      const report = await gameReportsRepo.getReport(reportOid);
      if (report) {
        reportId = report._id;
        target = { userId: report.accusedId, login: report.accusedLogin || null, displayName: report.accusedName };
      }
    } else {
      target = await chessGamesRepo.findPlayer(req.body.player);
    }
    if (!target) return res.redirect("/admin/game-bans?flash=player-not-found&q=" + encodeURIComponent(String(req.body.player || "").slice(0, 60)));
    await gameBansRepo.ban({ target, kinds: parsed.kinds, until: parsed.until, reason: parsed.reason, admin: req.user, reportId });
    await adminActionLogsRepo.logAction({
      admin: req.user,
      action: "gameBan.set",
      target: target.login || target.displayName || target.userId,
      details: `${parsed.kinds.join("+")} ${parsed.until ? "until " + parsed.until.toISOString() : "forever"}${parsed.reason ? " - " + parsed.reason : ""}`,
    });
    redirectWithFlash(res, backTo(req, fallback), "banned");
  } catch (err) {
    next(err);
  }
});

router.post("/admin/game-bans/:id/lift", settingsWriteLimiter, requireAdmin, verifyToken, async (req, res, next) => {
  try {
    const oid = chessGamesRepo.toObjectId(req.params.id);
    const row = oid ? await gameBansRepo.lift(oid, req.user) : null;
    if (row) {
      await adminActionLogsRepo.logAction({
        admin: req.user,
        action: "gameBan.lift",
        target: row.login || row.displayName || row.userId,
        details: row.kind,
      });
    }
    redirectWithFlash(res, backTo(req, "/admin/game-bans"), row ? "lifted" : "not-found");
  } catch (err) {
    next(err);
  }
});

module.exports = router;
