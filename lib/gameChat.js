// What a player may say in an online game's chat (realtime/quickMatchManager.js, the "chat"
// message). The text goes to the opponent and to every spectator, so it is cleaned here, once,
// before anyone sees it: control characters and bidirectional overrides out (an override can turn
// the rest of a line - or of the name next to it - around on the reader's screen), runs of
// whitespace folded to one space, and a length cap counted in code points so an emoji is one
// character, not two. The page draws the result with textContent, never as HTML.
"use strict";

const MAX_CHARS = 200;

// \p{Cc}: C0/C1 controls, newlines and tabs included (they are folded to spaces first).
// U+202A-U+202E and U+2066-U+2069: bidi embeddings, overrides and isolates. U+200B-U+200F:
// zero-width spaces/joiners and direction marks, invisible on the page.
const INVISIBLE = /[‪-‮⁦-⁩​-‏﻿]/g;
const CONTROL = /\p{Cc}/gu;

// The cleaned text, or null when nothing worth sending is left.
function cleanChatText(text) {
  if (typeof text !== "string") return null;
  const cleaned = text
    .replace(/\s+/g, " ")
    .replace(CONTROL, "")
    .replace(INVISIBLE, "")
    .trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  return chars.length > MAX_CHARS ? chars.slice(0, MAX_CHARS).join("").trimEnd() : cleaned;
}

module.exports = { MAX_CHARS, cleanChatText };
