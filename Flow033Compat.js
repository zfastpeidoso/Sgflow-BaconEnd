// Compatibilidade com o cliente 0.33. Versões 0.63+ seguem pelas rotas originais.
const express = require("express");
const Console = require("./ConsoleUtils");
const SharedData = require("./shared.json");
const KNOWN = new Set(require("./flow033_ids.json"));
const {
  UserModel, UserController, EconomyController, FriendsController, Database
} = require("./BackendUtils");

const VERSION = "0.33";
const isLegacy = (v) => /^0\.33(\.|$)/.test(String(v || ""));
// Todo ID de cosmético/mapa do shared atual
const CONTENT = new Set([
  ["Skins_v4", "SkinID"], ["Animations_v2", "ID"], ["Emotes_v2", "ID"],
  ["Footsteps_v2", "ID"], ["RoundLevels_v2", "LevelID"]
].flatMap(([list, key]) => (SharedData[list] || []).map((x) => x[key])));
const RARITY = { MYTHIC: "LEGENDARY", UNCOMMON: "COMMON" };

// Remove de qualquer lista os itens que apontam para conteúdo que o APK não tem
function clean(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => {
      const refs = typeof item === "string" ? [item]
        : item ? [item.SkinID, item.ID, item.TypeInfo, item.typeInfo, item.LevelID] : [];
      return refs.every((r) => !CONTENT.has(r) || KNOWN.has(r));
    }).map(clean);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) =>
      [k, k === "Rarity" && RARITY[v] ? RARITY[v] : clean(v)]));
  }
  return value;
}

const pick = [
  "_SharedVersion", "AdSettings", "BattlePass", "BattlePasses", "Levels", "RoundLevels_v2",
  "RoundRewards", "RewardPacks", "PurchasableItems", "ShopDef", "MatchmakingPools", "GeneralSettings"
];
const legacyShared = clean(Object.fromEntries(
  pick.filter((k) => SharedData[k] !== undefined).map((k) => [k, SharedData[k]])
));
Object.assign(legacyShared, {
  Skins_v4: clean(SharedData.Skins_v4 || []),
  Animations: clean(SharedData.Animations_v2 || []),
  Emotes: clean(SharedData.Emotes_v2 || []),
  Footsteps: clean(SharedData.Footsteps_v2 || []),
  Versions: Object.fromEntries(Object.keys(SharedData.Versions || {}).map((k) => [k, VERSION]))
});

const legacyUser = (user) => {
  if (!user) return user;
  const out = { ...(user.toObject ? user.toObject() : user) };
  for (const k of ["skins", "emotes", "animations", "footsteps"]) {
    if (Array.isArray(out[k])) out[k] = clean(out[k]);
  }
  return out;
};

const fresh = async (req) => legacyUser(await UserModel.findByStumbleId(req.user.stumbleId));
// O cliente 0.33 só atualiza o jogador se a resposta começar com {"User":
const sendUser = async (req, res, extra = {}) => res.json({ User: await fresh(req), ...extra });

const router = express.Router();

// Respostas de rotas já existentes: filtra o objeto User para o cliente antigo
router.use((req, res, next) => {
  if (!isLegacy(req.body?.Version || req.user?.version) && !req.path.startsWith("/shared/0.33")) return next("router");
  const json = res.json.bind(res);
  res.json = (body) => json(body?.User ? { ...body, User: legacyUser(body.User) } : body);
  next();
});

const auth = (handler) => async (req, res) => {
  if (!req.user) return res.status(401).json("UNAUTHORIZED");
  try {
    await handler(req, res);
  } catch (err) {
    Console.error("Flow033", req.path, err);
    res.status(500).json({ message: "Internal server error" });
  }
};

// Reaproveita um controller atual e devolve {User: ...}
const wrap = (controller, prepare) => auth(async (req, res) => {
  prepare?.(req);
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400) return json(body);
    fresh(req).then((User) => json({ User }))
      .catch(() => res.status(500) && json({ message: "Internal server error" }));
    return res;
  };
  await controller(req, res);
});

router.all("/shared/*", (req, res) => res.json(legacyShared));

router.all(["/round/finish/:round", "/round/finishv2/:round"], auth(async (req, res) => {
  const { user } = req;
  const round = Number(req.params.round);
  await UserModel.update(user.stumbleId, {
    crowns: (user.crowns || 0) + (round === 3 ? 1 : 0),
    skillRating: (user.skillRating || 0) + (round === 3 ? 20 : round === 2 ? 10 : 0),
    experience: (user.experience || 0) + 100,
    "battlePass.passTokens": (user.battlePass?.passTokens || 0) + 10
  });
  await sendUser(req, res);
}));

router.all("/round/check", (req, res) => res.json({}));
router.all("/user/refresheconomy", auth((req, res) => sendUser(req, res)));

router.all(["/user/friend/add/:id?", "/friends/add/:id?"],
  wrap(FriendsController.request, (req) => { req.body = { UserId: Number(req.params.id ?? req.body?.UserId ?? req.body?.friendId) }; }));
router.all("/user/friend/remove/:id?",
  wrap(FriendsController.remove, (req) => { req.params.UserId = Number(req.params.id ?? req.body?.UserId ?? req.body?.friendId); }));
router.all("/user/search", auth((req, res) => {
  req.body = { UserName: String(req.body?.UserName || req.body?.Username || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&") };
  return FriendsController.search(req, res);
}));

router.all("/user/profile/:id", auth((req, res) => {
  req.body = { ...req.body, userID: req.params.id };
  return UserController.getProfile(req, res);
}));

for (const platform of ["google", "facebook"]) {
  router.all(`/user/link${platform}`, wrap(UserController.linkPlatform, (req) => {
    req.body = { platform, platformId: req.body?.GoogleId || req.body?.FacebookId };
  }));
}

router.all("/highscore/:type(crowns|rank)/list", (req, res, next) => {
  if (req.query.country === "global") req.query.country = "";
  UserController.getHighscore(req, res, next);
});

// Passe de batalha antigo: { TierIndex, IsPremium }
router.all(["/battlepass/claim", "/battlepass/claimv2"], auth(async (req, res) => {
  const index = Number(req.body?.TierIndex);
  const premium = req.body?.IsPremium === true;
  const tiers = legacyShared.BattlePass?.Tiers || [];
  const tier = Number.isInteger(index) ? tiers[index] : null;
  const pass = req.user.battlePass || {};
  if (!tier || (premium && !pass.hasPurchased)) return res.status(400).json({ message: "Invalid claim" });
  const needed = tiers.slice(0, index + 1).reduce((sum, t) => sum + (t.Tokens || 0), 0);
  if ((pass.passTokens || 0) < needed) return res.status(400).json({ message: "Tier locked" });

  const slot = `flow033:${index}:${premium}`;
  const result = await Database.collections.Users.updateOne(
    { stumbleId: req.user.stumbleId, "battlePass.slotsClaimed": { $ne: slot } },
    { $push: { "battlePass.slotsClaimed": slot } }
  );
  if (!result.modifiedCount) return res.status(400).json({ message: "Slot already claimed" });

  for (const r of (premium ? tier.PremiumReward : tier.FreeReward) || []) {
    const type = r.RewardType || r.Type;
    if (type === "CURRENCY") await UserModel.addBalance(req.user.deviceId, r.TypeInfo, r.Amount || 0);
    if (type === "SKIN" && KNOWN.has(r.TypeInfo)) await UserModel.addSkin(req.user.stumbleId, r.TypeInfo);
  }
  await sendUser(req, res);
}));

async function chargeGems(req, res, price) {
  if (UserModel.getBalanceAmount(req.user, "gems") < price) {
    res.status(402).json({ error: "INSUFFICIENT_FUNDS" });
    return false;
  }
  await UserModel.removeBalance(req.user.deviceId, "gems", price);
  return true;
}

router.all(["/battlepass/purchase", "/battlepass/purchasev2"], auth(async (req, res) => {
  if (!req.user.battlePass?.hasPurchased) {
    if (!(await chargeGems(req, res, legacyShared.BattlePass?.PremiumCost ?? 1200))) return;
    await UserModel.update(req.user.stumbleId, { hasBattlePass: true, "battlePass.hasPurchased": true });
  }
  await sendUser(req, res);
}));

router.all(["/battlepass/purchasetier", "/battlepass/purchasetierv2"], auth(async (req, res) => {
  const tiers = legacyShared.BattlePass?.Tiers || [];
  let total = 0;
  const target = tiers.find((t) => (total += t.Tokens || 0) > (req.user.battlePass?.passTokens || 0));
  if (target) {
    if (!(await chargeGems(req, res, legacyShared.BattlePass?.TierCost ?? 30))) return;
    await UserModel.update(req.user.stumbleId, { "battlePass.passTokens": total });
  }
  await sendUser(req, res);
}));

router.all(["/economy/purchase/:item", "/economy/currency/buy/:item"], wrap(EconomyController.purchase));

// Cosméticos: as contas já recebem tudo na criação, então só garante a posse
router.all([
  "/economy/purchaseskinv2/:id", "/economy/purchaseskinvariant/:id/:variant?",
  "/economy/purchaseofferskin/:id", "/economy/purchaserandomskinv4/:id?", "/economy/skindrop/:id?"
], auth(async (req, res) => {
  const { id } = req.params;
  if (/^SKIN\d+$/.test(id || "") && KNOWN.has(id)) await UserModel.addSkin(req.user.stumbleId, id);
  await sendUser(req, res);
}));

// Pacotes grátis: não credita nada, só responde no formato esperado
router.all(["/economy/rewardpack/give/:name?", "/economy/rewardpack/onetime/:name?"],
  auth((req, res) => sendUser(req, res)));

router.all(["/servers", "/servers/region/:region?"], (req, res) => res.json([]));

module.exports = router;
