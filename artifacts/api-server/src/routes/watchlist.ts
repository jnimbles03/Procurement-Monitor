import { Router, Request, Response } from "express";
import { db } from "@workspace/db";
import { watchlistEntriesTable } from "@workspace/db";
import { eq, ilike, or } from "drizzle-orm";
import { insertWithinCap, oversizedField, parsePage, WatchlistFullError } from "../lib/watchlistLimits";

const router = Router();

const MAX_SEARCH_LENGTH = 200;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

router.get("/watchlist", async (req: Request, res: Response): Promise<void> => {
  try {
    const { pageSize, offset } = parsePage(req.query);
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, MAX_SEARCH_LENGTH) : "";
    const pattern = `%${escapeLike(search)}%`;
    const entries = await db
      .select()
      .from(watchlistEntriesTable)
      .where(search ? or(ilike(watchlistEntriesTable.agency, pattern), ilike(watchlistEntriesTable.competitor, pattern)) : undefined)
      .orderBy(watchlistEntriesTable.id)
      .limit(pageSize)
      .offset(offset);
    res.json(entries);
  } catch (err) {
    req.log.error({ err }, "Failed to list watchlist entries");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/watchlist", async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body;
    const searchTerms = Array.isArray(body.searchTerms)
      ? (body.searchTerms as string[])
      : typeof body.searchTerms === "string"
      ? (body.searchTerms as string).split(",").map((s) => s.trim()).filter(Boolean)
      : [];

    const values = {
      agency: body.agency,
      searchTerms,
      state: body.state ?? "",
      tcv: body.tcv ?? "0",
      reason: body.reason ?? "",
      competitor: body.competitor ?? "",
      rebidWindowStart: body.rebidWindowStart ?? null,
      rebidWindowEnd: body.rebidWindowEnd ?? null,
      priority: body.priority ?? "WATCH",
      notes: body.notes ?? "",
    };
    const tooLarge = oversizedField(values);
    if (tooLarge) {
      res.status(400).json({ error: tooLarge });
      return;
    }

    const [entry] = await insertWithinCap([values]);

    res.status(201).json(entry);
  } catch (err) {
    if (err instanceof WatchlistFullError) {
      res.status(409).json({ error: err.message });
      return;
    }
    req.log.error({ err }, "Failed to create watchlist entry");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/watchlist/:id", async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(String(req.params.id), 10);
    const [entry] = await db.select().from(watchlistEntriesTable).where(eq(watchlistEntriesTable.id, id));
    if (!entry) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(entry);
  } catch (err) {
    req.log.error({ err }, "Failed to get watchlist entry");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/watchlist/:id", async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(String(req.params.id), 10);
    const body = req.body;
    const searchTerms = Array.isArray(body.searchTerms)
      ? (body.searchTerms as string[])
      : typeof body.searchTerms === "string"
      ? (body.searchTerms as string).split(",").map((s) => s.trim()).filter(Boolean)
      : [];

    const values = {
      agency: body.agency,
      searchTerms,
      state: body.state ?? "",
      tcv: body.tcv ?? "0",
      reason: body.reason ?? "",
      competitor: body.competitor ?? "",
      rebidWindowStart: body.rebidWindowStart ?? null,
      rebidWindowEnd: body.rebidWindowEnd ?? null,
      priority: body.priority ?? "WATCH",
      notes: body.notes ?? "",
    };
    const tooLarge = oversizedField(values);
    if (tooLarge) {
      res.status(400).json({ error: tooLarge });
      return;
    }

    const [entry] = await db
      .update(watchlistEntriesTable)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(watchlistEntriesTable.id, id))
      .returning();

    if (!entry) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(entry);
  } catch (err) {
    req.log.error({ err }, "Failed to update watchlist entry");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/watchlist/:id", async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(String(req.params.id), 10);
    const [deleted] = await db
      .delete(watchlistEntriesTable)
      .where(eq(watchlistEntriesTable.id, id))
      .returning();
    if (!deleted) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(204).send();
  } catch (err) {
    req.log.error({ err }, "Failed to delete watchlist entry");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
