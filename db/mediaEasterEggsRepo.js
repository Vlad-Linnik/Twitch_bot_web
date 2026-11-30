"use strict";

// MediaEasterEggs (web db) - the site admin's Easter eggs for movie and game cards, global, not
// per channel: { match, icon, note, updatedAt, by } (shape: lib/mediaEasterEggs.js normalizeEgg).
// Every card render asks for the list, so it is held in memory for CACHE_MS and dropped on every
// write - an edit shows on the next page load.
const { ObjectId } = require("mongodb");
const { connectWeb } = require("./connection");
const { normalizeEgg } = require("../lib/mediaEasterEggs");

const CACHE_MS = 60 * 1000;

let col;
let cache = null;
let cacheAt = 0;

async function collection() {
  if (col) return col;
  const db = await connectWeb();
  col = db.collection("MediaEasterEggs");
  return col;
}

function shape(doc) {
  const clean = normalizeEgg(doc);
  if (!clean) return null;
  return { id: String(doc._id), ...clean, updatedAt: doc.updatedAt || null, by: doc.by || null };
}

async function listEggs() {
  const c = await collection();
  const docs = await c.find({}).sort({ updatedAt: -1 }).toArray();
  return docs.map(shape).filter(Boolean);
}

// For card renders: the cached list. A failed read is an empty list - an Easter egg must never be
// the reason a card page does not open.
async function getEggsCached() {
  if (cache && Date.now() - cacheAt < CACHE_MS) return cache;
  try {
    cache = await listEggs();
  } catch (err) {
    console.error("[mediaEasterEggsRepo] list failed:", err.message);
    cache = cache || [];
  }
  cacheAt = Date.now();
  return cache;
}

function invalidate() {
  cache = null;
}

// Returns the saved egg, or null when it is not a valid one.
async function addEgg(egg, by) {
  const clean = normalizeEgg(egg);
  if (!clean) return null;
  const c = await collection();
  const doc = { ...clean, updatedAt: new Date(), by: by || null };
  const { insertedId } = await c.insertOne(doc);
  invalidate();
  return shape({ _id: insertedId, ...doc });
}

// Resolves to the removed egg (for its upload), or null.
async function deleteEgg(id) {
  if (!ObjectId.isValid(id)) return null;
  const c = await collection();
  const removed = await c.findOneAndDelete({ _id: new ObjectId(id) });
  invalidate();
  return removed ? shape(removed) || { icon: removed.icon } : null;
}

module.exports = { listEggs, getEggsCached, addEgg, deleteEgg };
