// The emotes a wheel's centre may show (the movie wheel, the auction's wheel): the channel's own
// sets first (7TV, Twitch, BTTV, FFZ), then the global ones, each name once, and only pictures the
// page's CSP lets through. A provider that fails just leaves its set out.
const emoteImages = require("../twitch/emoteImages");
const { isAllowedImageUrl } = require("./emoteImageHosts");

const MAX = 2000;

async function channelEmoteList(channelId) {
  const id = String(channelId);
  const sets = await Promise.all(
    [
      emoteImages.getSevenTvEmoteImages(id),
      emoteImages.getChannelEmoteImages(id),
      emoteImages.getBttvEmoteImages(id),
      emoteImages.getFfzEmoteImages(id),
      emoteImages.getSevenTvGlobalImages(),
      emoteImages.getGlobalEmoteImages(),
    ].map((p) => Promise.resolve(p).catch(() => new Map()))
  );
  const seen = new Set();
  const emotes = [];
  for (const set of sets) {
    for (const [name, url] of set || []) {
      if (seen.has(name) || !isAllowedImageUrl(url)) continue;
      seen.add(name);
      emotes.push({ name, url });
    }
  }
  return emotes.slice(0, MAX);
}

module.exports = { channelEmoteList };
