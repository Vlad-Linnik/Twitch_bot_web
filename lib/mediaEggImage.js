"use strict";

// Pictures for the media cards' Easter eggs (lib/mediaEasterEggs.js), uploaded on /admin/media/eggs.
// Re-encoded like every uploaded picture on the site (lib/donationMediaPlaceholder.js's encoder),
// at icon size; transparency and animation survive the WebP.
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { encodePlaceholder, PlaceholderError, MAX_UPLOAD_BYTES } = require("./donationMediaPlaceholder");

const UPLOAD_DIR = path.join(__dirname, "..", "public", "uploads", "media", "eggs");
const URL_PREFIX = "/uploads/media/eggs/";
// Drawn at up to 32 px in the picker; twice that and more for a sharp HiDPI picture.
const ICON_SIDE = 128;

// buffer -> "/uploads/media/eggs/<32 hex>.webp". Throws PlaceholderError.
async function saveEggImage(buf) {
  const out = await encodePlaceholder(buf, { width: ICON_SIDE, height: ICON_SIDE });
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  const name = `${crypto.randomBytes(16).toString("hex")}.webp`;
  await fs.writeFile(path.join(UPLOAD_DIR, name), out);
  return URL_PREFIX + name;
}

// Only a file of ours, by its exact name shape - the stored value is never trusted as a path.
async function deleteEggImage(url) {
  const match = typeof url === "string" && url.match(/^\/uploads\/media\/eggs\/([a-f0-9]{32}\.webp)$/);
  if (!match) return;
  await fs.unlink(path.join(UPLOAD_DIR, match[1])).catch(() => {});
}

module.exports = { saveEggImage, deleteEggImage, PlaceholderError, MAX_UPLOAD_BYTES };
