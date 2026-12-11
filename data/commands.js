// Hand-maintained list of the bot's chat commands, and the only written-down one: the bot repo
// has no command reference of its own. Deliberately not fetched cross-repo (see PLAN.md) -
// update it whenever the bot's command set changes.
//
// `cooldown` mirrors TwitchBot/config/channelSettings.js's DEFAULT_CHANNEL_SETTINGS
// cooldownMs (null where the command has no configurable cooldown). `descriptionKey`/
// `useCaseKey`/`categoryKey`/`accessKey` are config/locales/*.json paths, resolved
// via t() in commands.ejs so descriptions translate along with the rest of the site.
//
// `configKey` names the matching key under ChannelConfig.commands (see
// config/defaultChannelConfig.json) so lib/commandsView.js can resolve a channel's
// actual signature/cooldown/enabled state on top of these defaults - omit it for
// commands with no per-channel override (e.g. !customcommands). Some
// commands share a configKey but read a different field of it (`signatureField`,
// default "signature") - !remexception reads `exception.remSignature`, !muteaccept
// reads `muteduel.acceptSignature`. `noCooldownOverride` opts a row out of cooldown
// resolution even though its configKey has a cooldownMs field that belongs to a
// sibling row sharing the same key (muteduel's cooldownMs governs !muteduel, not
// !muteaccept).
module.exports = [
  {
    categoryKey: "commands.category.chatStats",
    commands: [
      { signature: "!topchatters [day|week|month|all]", accessKey: "commands.access.all", cooldown: "15s", descriptionKey: "commands.desc.topchatters", useCaseKey: "commands.useCase.topchatters", configKey: "topchatters" },
      { signature: "!topsmiles [period]", accessKey: "commands.access.all", cooldown: "15s", descriptionKey: "commands.desc.topsmiles", useCaseKey: "commands.useCase.topsmiles", configKey: "topsmiles" },
      { signature: "!countword <word>", accessKey: "commands.access.all", cooldown: "15s", descriptionKey: "commands.desc.countword", useCaseKey: "commands.useCase.countword", configKey: "countword" },
      { signature: "!countmsg [period]", accessKey: "commands.access.all", cooldown: "15s", descriptionKey: "commands.desc.countmsg", useCaseKey: "commands.useCase.countmsg", configKey: "countmsg" },
      { signature: "!countunique [period]", accessKey: "commands.access.all", cooldown: "15s", descriptionKey: "commands.desc.countunique", useCaseKey: "commands.useCase.countunique", configKey: "countunique" },
      { signature: "!botinfo", accessKey: "commands.access.mod", cooldown: null, descriptionKey: "commands.desc.botinfo", useCaseKey: "commands.useCase.botinfo", configKey: "botinfo" },
      { signature: "!randomclip", accessKey: "commands.access.all", cooldown: "30s", descriptionKey: "commands.desc.randomclip", useCaseKey: "commands.useCase.randomclip", configKey: "randomclip" },
      { signature: "!weather [city]", accessKey: "commands.access.all", cooldown: "15s", descriptionKey: "commands.desc.weather", useCaseKey: "commands.useCase.weather", configKey: "weather" },
      { signature: "!song", accessKey: "commands.access.all", cooldown: "15s", descriptionKey: "commands.desc.track", useCaseKey: "commands.useCase.track", configKey: "track" },
    ],
  },
  {
    categoryKey: "commands.category.moderation",
    commands: [
      { signature: "!update7tv", accessKey: "commands.access.mod", cooldown: "30s", descriptionKey: "commands.desc.update7tv", useCaseKey: "commands.useCase.update7tv", configKey: "update7tv" },
      { signature: "!longban @user <duration|date> timeout|ban [reason]", accessKey: "commands.access.mod", cooldown: null, descriptionKey: "commands.desc.longban", useCaseKey: "commands.useCase.longban", configKey: "longban" },
      { signature: "!cancellongban @user", accessKey: "commands.access.mod", cooldown: null, descriptionKey: "commands.desc.cancellongban", useCaseKey: "commands.useCase.cancellongban", configKey: "cancellongban" },
      { signature: "!longbans", accessKey: "commands.access.mod", cooldown: null, descriptionKey: "commands.desc.longbans", useCaseKey: "commands.useCase.longbans", configKey: "longbans" },
      { signature: "!clip hide|show|pause|play|skip", accessKey: "commands.access.mod", cooldown: null, descriptionKey: "commands.desc.clip", useCaseKey: "commands.useCase.clip", configKey: "clip" },
      { signature: "!marker [описание]", accessKey: "commands.access.modOrAll", cooldown: "10s", descriptionKey: "commands.desc.marker", useCaseKey: "commands.useCase.marker", configKey: "marker" },
      { signature: "!sr <ссылка YouTube>", accessKey: "commands.access.modOrAll", cooldown: "30s", descriptionKey: "commands.desc.sr", useCaseKey: "commands.useCase.sr", configKey: "sr" },
    ],
  },
  {
    categoryKey: "commands.category.miniGames",
    commands: [
      { signature: "!muteduel [@user] [seconds]", accessKey: "commands.access.all", cooldown: "50s", descriptionKey: "commands.desc.muteduel", useCaseKey: "commands.useCase.muteduel", configKey: "muteduel", signatureField: "signature" },
      { signature: "!muteaccept", accessKey: "commands.access.all", cooldown: null, descriptionKey: "commands.desc.muteaccept", useCaseKey: "commands.useCase.muteaccept", configKey: "muteduel", signatureField: "acceptSignature", noCooldownOverride: true },
      { signature: "!совет", accessKey: "commands.access.all", cooldown: null, descriptionKey: "commands.desc.sovet", useCaseKey: "commands.useCase.sovet" },
    ],
  },
  // Last on purpose: its one all-access row ends the "everyone" section, right before "moderators".
  {
    categoryKey: "commands.category.variables",
    commands: [
      { signature: "!addvar #name [mod]", accessKey: "commands.access.mod", cooldown: null, descriptionKey: "commands.desc.addvar", useCaseKey: "commands.useCase.addvar", configKey: "addvar" },
      { signature: "!delvar #name", accessKey: "commands.access.mod", cooldown: null, descriptionKey: "commands.desc.delvar", useCaseKey: "commands.useCase.delvar", configKey: "delvar" },
      { signature: "!vars", accessKey: "commands.access.mod", cooldown: null, descriptionKey: "commands.desc.vars", useCaseKey: "commands.useCase.vars", configKey: "vars" },
      { signature: "#name / #name + N / #name - N", accessKey: "commands.access.allExceptionListed", cooldown: "10s", descriptionKey: "commands.desc.varUpdate", useCaseKey: "commands.useCase.varUpdate", configKey: "varUpdate" },
      { signature: "!addexception username", accessKey: "commands.access.mod", cooldown: null, descriptionKey: "commands.desc.addexception", useCaseKey: "commands.useCase.addexception", configKey: "exception", signatureField: "signature" },
      { signature: "!remexception username", accessKey: "commands.access.mod", cooldown: null, descriptionKey: "commands.desc.remexception", useCaseKey: "commands.useCase.remexception", configKey: "exception", signatureField: "remSignature" },
    ],
  },
];
