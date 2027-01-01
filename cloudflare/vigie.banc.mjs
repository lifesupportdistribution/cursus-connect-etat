// Banc de la vigie : rejoue ses comportements sans reseau ni Cloudflare.
// D1 est simule par le SQLite integre a Node (D1 EST du SQLite) : les requetes
// sont celles du Worker, executees pour de vrai. Heures SIMULEES uniquement.
//   node cloudflare/vigie.banc.mjs
import w, { sonder, recevoirSignal, tableau, verifierEcheances, abonnement, epreuver } from "./vigie.js";
// [lot 10] compte EXACT des scenarios : un scenario saute ne passe plus inapercu.
const SCENARIOS_ATTENDUS = 61; // [module 2] +15 : abonnement en trois langues (4), parcours (11)
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

// --- D1 sur SQLite ---
const db = new DatabaseSync(":memory:");
const D1 = {
  prepare(sql) {
    let args = [];
    const st = {
      bind(...a) { args = a; return st; },
      async run() { db.prepare(sql).run(...args); return {}; },
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async all() { return { results: db.prepare(sql).all(...args) }; },
    };
    return st;
  },
  async batch(sts) { for (const s of sts) await s.run(); return []; },
};
const ligne = (sql, ...a) => db.prepare(sql).get(...a);

// --- faux reseau ---
let reponses = {}, appels = [], rdap = { date: null, ko: false }, tem = { ko: false }, epreuve = { prod: null, test: null };
globalThis.fetch = async (url, o = {}) => {
  appels.push({ url, o });
  if (url.startsWith("https://api.pushover.net")) { const p = Object.fromEntries(o.body); appels.at(-1).pushover = p; return globalThis.PUSHOVER_KO ? new Response('{"status":0,"errors":["bad"]}', { status: 400 }) : new Response('{"status":1}', { status: 200 }); }
  if (url.startsWith("https://api.github.com")) return new Response(null, { status: 204 });
  if (url.startsWith("https://raw.githubusercontent.com")) return new Response(JSON.stringify({ composants: { application: { jours: { "2026-09-18": { n: 40, ko: 1 } } } } }));
  if (url.startsWith("https://api.scaleway.com/transactional-email/")) { appels.at(-1).tem = JSON.parse(o.body); appels.at(-1).auth = o.headers["X-Auth-Token"]; return tem.ko ? new Response('{"message":"refus"}', { status: 403 }) : new Response('{"emails":[{"id":"x"}]}', { status: 200 }); }
  if (url.endsWith("/api/epreuve")) { appels.at(-1).epreuve = { url, auth: o.headers.Authorization, corps: JSON.parse(o.body) }; const e = url.startsWith("https://prod") ? epreuve.prod : epreuve.test; if (e === "404") return new Response("", { status: 404 }); if (e === "reseau") throw new Error("ECONNRESET"); return new Response(JSON.stringify(e), { status: e.ok ? 200 : 503, headers: { "content-type": "application/json" } }); }
  if (url.startsWith("https://rdap.org/")) return rdap.ko ? new Response("", { status: 503 }) : new Response(JSON.stringify({ events: [{ eventAction: "registration", eventDate: "2025-01-01T00:00:00Z" }, { eventAction: "expiration", eventDate: rdap.date + "T12:00:00Z" }] }));
  const r = reponses[url];
  if (r === "timeout") { const e = new Error("x"); e.name = "AbortError"; throw e; }
  if (r === "reseau") throw new Error("ECONNRESET");
  return new Response(JSON.stringify(r.corps), { status: r.status, headers: { "content-type": "application/json" } });
};
const OK = { status: 200, corps: { version: "1.575.0", etat: "ok", base: "ok", stockage: "ok", courriel: "ok", cloisonnement: "actif", tls: "ca_fournie", schema: 14, schemaRequis: 14 } };
const KO = { status: 503, corps: { version: "1.575.0", etat: "hors service", base: "indisponible", stockage: "ok", courriel: "ok", cloisonnement: "actif", tls: "ca_fournie", schema: 14, schemaRequis: 14 } };
const DEG = { status: 200, corps: { version: "1.575.0", etat: "degrade", base: "ok", stockage: "ok", cloisonnement: "actif", tls: "ca_fournie", courriel: "indisponible" } };
const env = { SONDE_PRODUCTION_URL: "https://prod/api/sante", SONDE_TEST_URL: "https://test/api/sante", GITHUB_JETON: "g", PUSHOVER_JETON: "p", PUSHOVER_UTILISATEUR: "u", VIGIE_SIGNAL_JETON: "jeton-signal", VIGIE_TABLEAU_MDP: "mdp", ETAT: D1,
  SCW_TEM_CLE: "cle-tem", SCW_PROJET: "projet-1", ABONNEMENT_EXPEDITEUR: "etat@cursusconnect.com", ABONNEMENT_ORIGINE: "https://status.cursusconnect.com", VIGIE_URL: "https://vigie.test",
  EPREUVE_DESTINATAIRE: "temoin@lifesupportdistribution.fr" };
const EP_OK = { ok: true, environnement: "production", version: "1.577.0", reussies: 9, total: 9, epreuves: [{ nom: "stockage", ok: true, ms: 300, detail: "ecrit, relu, efface" }, { nom: "courriel", ok: true, ms: 800, detail: "envoye" }] };
const EP_KO = { ok: false, environnement: "production", version: "1.577.0", reussies: 7, total: 9, epreuves: [{ nom: "stockage", ok: false, ms: 300, detail: "PUT 403" }, { nom: "maintenance", ok: false, ms: 12, detail: "password authentication failed" }, { nom: "courriel", ok: true, ms: 800, detail: "envoye" }] };
epreuve.prod = EP_OK; epreuve.test = { ...EP_OK, environnement: "test" };
const eps = () => appels.filter((a) => a.epreuve).map((a) => a.epreuve);
const tems = () => appels.filter((a) => a.tem).map((a) => a.tem);
const tick = (iso, e = env) => w.scheduled({ scheduledTime: Date.parse(iso) }, e, {});
const pushs = () => appels.filter((a) => a.pushover).map((a) => a.pushover);
const github = () => appels.filter((a) => a.url.includes("api.github.com")).length;
const raz = () => { appels = []; };
const signal = (corps, jeton = "jeton-signal", iso = "2026-09-19T12:00:00Z", e = env) => recevoirSignal(new Request("https://vigie/signal", { method: "POST", headers: { Authorization: `Bearer ${jeton}`, "Content-Type": "application/json" }, body: JSON.stringify(corps) }), e, new Date(iso));
let n = 0; const ok = (m) => { n++; console.log("ok  " + m); };

// 1. tout va bien, minute 07 : dispatch, aucun push
reponses = { "https://prod/api/sante": OK, "https://test/api/sante": OK };
await tick("2026-09-19T10:07:00Z"); assert.equal(github(), 1); assert.equal(pushs().length, 0); ok("minute 07 : dispatch GitHub, aucune alerte"); raz();
await tick("2026-09-19T10:08:00Z"); assert.equal(github(), 0); ok("minute 08 : pas de dispatch"); raz();
// 2. premiere panne : en attente, pas d'alerte
reponses["https://prod/api/sante"] = KO;
await tick("2026-09-19T10:09:00Z"); assert.equal(pushs().length, 0); assert.equal(ligne("SELECT en_attente FROM etat WHERE env='production'").en_attente, "hors_service"); ok("1er echec : en attente, pas d'alerte"); raz();
// 3. second echec : urgence
await tick("2026-09-19T10:10:00Z"); let p = pushs(); assert.equal(p.length, 1); assert.equal(p[0].priority, "2"); assert.equal(p[0].retry, "60"); assert.equal(p[0].expire, "3600");
assert.match(p[0].message, /HORS SERVICE depuis 12:10/); assert.match(p[0].message, /base indisponible/); assert.equal(ligne("SELECT verdict FROM etat WHERE env='production'").verdict, "hors_service"); ok("2e echec : alerte urgence, heure de Paris, cause"); raz();
// 4. minute suivante : silence
await tick("2026-09-19T10:11:00Z"); assert.equal(pushs().length, 0); ok("panne qui dure : pas de nouvelle alerte a la minute"); raz();
// 5. une heure plus tard (temps simule) : rappel haute
await tick("2026-09-19T11:11:00Z"); p = pushs(); assert.equal(p.length, 1); assert.equal(p[0].priority, "1"); assert.match(p[0].message, /Toujours hors service/); ok("apres 1 h : rappel priorite haute"); raz();
// 6. retablissement : 2 releves ok, puis priorite normale avec duree
reponses["https://prod/api/sante"] = OK;
await tick("2026-09-19T11:12:00Z"); assert.equal(pushs().length, 0);
await tick("2026-09-19T11:13:00Z"); p = pushs(); assert.equal(p.length, 1); assert.equal(p[0].priority, "0"); assert.match(p[0].message, /Retabli a 13:13 apres 1 h 03/); ok("retablissement : priorite normale, duree exacte"); raz();
// 7. un echec isole puis ok : aucune alerte
reponses["https://prod/api/sante"] = "timeout"; await tick("2026-09-19T11:14:00Z");
reponses["https://prod/api/sante"] = OK; await tick("2026-09-19T11:15:00Z"); assert.equal(pushs().length, 0); assert.equal(ligne("SELECT en_attente FROM etat WHERE env='production'").en_attente, null); ok("hoquet isole : aucune alerte, attente effacee"); raz();
// 8. degrade -> priorite haute
reponses["https://prod/api/sante"] = DEG; await tick("2026-09-19T11:16:00Z"); await tick("2026-09-19T11:17:00Z");
p = pushs(); assert.equal(p.length, 1); assert.equal(p[0].priority, "1"); assert.match(p[0].message, /DEGRADE/); assert.match(p[0].message, /courriel indisponible/); ok("degrade : priorite haute, cause courriel"); raz();
reponses["https://prod/api/sante"] = OK; await tick("2026-09-19T11:18:00Z"); await tick("2026-09-19T11:19:00Z"); raz();
// 9. test : sonde aux multiples de 5 seulement, priorite 0
reponses["https://test/api/sante"] = "reseau";
await tick("2026-09-19T11:21:00Z"); assert.equal(appels.filter((a) => a.url.startsWith("https://test")).length, 0); ok("test : pas sonde hors multiples de 5"); raz();
await tick("2026-09-19T11:25:00Z"); await tick("2026-09-19T11:31:00Z"); await tick("2026-09-19T11:35:00Z"); p = pushs(); assert.equal(p.length, 1); assert.equal(p[0].priority, "0"); assert.match(p[0].title, /test/); assert.match(p[0].message, /INJOIGNABLE/); ok("test : alerte apres 2 sondes, priorite normale"); raz();
await tick("2026-09-19T13:40:00Z"); assert.equal(pushs().length, 0); ok("test : pas de rappel horaire"); raz();
// 10. [lot 6, P3-02] Pushover en panne : la transition est ENREGISTREE quand meme, l'alerte
//     est mise en attente et rejouee a la minute suivante, une seule fois
reponses["https://prod/api/sante"] = KO; await tick("2026-09-19T13:41:00Z");
globalThis.PUSHOVER_KO = true; await assert.rejects(tick("2026-09-19T13:42:00Z"), /Pushover refuse/);
assert.equal(ligne("SELECT verdict FROM etat WHERE env='production'").verdict, "hors_service");
assert.equal(ligne("SELECT COUNT(*) AS c FROM compteurs WHERE cle = 'alerte:production'").c, 1); raz();
globalThis.PUSHOVER_KO = false; await tick("2026-09-19T13:43:00Z"); p = pushs(); assert.equal(p.length, 1); assert.equal(p[0].priority, "2");
assert.match(p[0].message, /HORS SERVICE depuis 15:42/); assert.match(p[0].message, /alerte differee/);
assert.equal(ligne("SELECT COUNT(*) AS c FROM compteurs WHERE cle LIKE 'alerte:%'").c, 0); raz();
await tick("2026-09-19T13:44:00Z"); assert.equal(pushs().length, 0);
ok("Pushover en echec : transition enregistree, alerte differee rejouee une seule fois"); raz();
// 11. classification des reponses
reponses["https://x/"] = { status: 500, corps: { erreur: "x" } }; assert.equal((await sonder("https://x/")).verdict, "injoignable");
reponses["https://x/"] = { status: 200, corps: { etat: "hors service" } }; assert.equal((await sonder("https://x/")).verdict, "hors_service");
reponses["https://x/"] = "timeout"; const s = await sonder("https://x/"); assert.equal(s.verdict, "injoignable"); assert.match(s.detail, /10 s/); ok("classification des reponses");
// 12. mesures horaires et journal des transitions
const m = ligne("SELECT SUM(n) AS n, SUM(ko) AS ko FROM mesures WHERE env='production'");
assert.ok(m.n === 23 && m.ko === 11, JSON.stringify(m)); // 23 passages simules, dont 11 non ok (4 panne, 1 delai, 2 degrade, 4 panne dont le rejeu)
const tr = db.prepare("SELECT de, vers FROM transitions WHERE env='production' ORDER BY id").all().map((x) => `${x.de}>${x.vers}`);
assert.deepEqual(tr, ["ok>hors_service", "hors_service>ok", "ok>degrade", "degrade>ok", "ok>hors_service"]); ok("mesures horaires et transitions journalisees");
reponses["https://prod/api/sante"] = OK; await tick("2026-09-19T13:45:00Z"); await tick("2026-09-19T13:46:00Z"); raz();

// 13. /signal : ferme sans jeton, refuse un mauvais jeton, une forme invalide
assert.equal((await signal({ env: "production", type: "tache", nom: "purges", ok: true }, "x", undefined, { ...env, VIGIE_SIGNAL_JETON: "" })).status, 404);
assert.equal((await signal({ env: "production", type: "tache", nom: "purges", ok: true }, "faux")).status, 401);
assert.equal((await signal({ env: "prod", type: "tache", nom: "purges", ok: true })).status, 400);
assert.equal((await signal({ env: "production", type: "tache", nom: "Purges !", ok: true })).status, 400);
assert.equal((await signal({ env: "production", type: "tache", nom: "purges", ok: "oui" })).status, 400);
assert.equal(pushs().length, 0); ok("/signal : 404 sans jeton configure, 401, 400 sur forme invalide"); raz();
// 14. taches : premier signe de vie silencieux, echec alerte, rafale contenue, retour
assert.equal((await signal({ env: "production", type: "tache", nom: "purges", ok: true, detail: "rien" }, undefined, "2026-09-19T03:00:00Z")).status, 204);
assert.equal(pushs().length, 0);
await signal({ env: "production", type: "tache", nom: "sauvegardes", ok: false, detail: "centre X : echec" }, undefined, "2026-09-19T10:00:00Z");
p = pushs(); assert.equal(p.length, 1); assert.equal(p[0].priority, "1"); assert.match(p[0].message, /« sauvegardes » a echoue a 12:00/); raz();
await signal({ env: "production", type: "tache", nom: "sauvegardes", ok: false }, undefined, "2026-09-19T10:30:00Z"); assert.equal(pushs().length, 0);
await signal({ env: "production", type: "tache", nom: "sauvegardes", ok: false }, undefined, "2026-09-19T11:05:00Z");
p = pushs(); assert.equal(p.length, 1); assert.match(p[0].message, /3 fois/); raz();
await signal({ env: "production", type: "tache", nom: "sauvegardes", ok: true }, undefined, "2026-09-19T16:00:00Z");
p = pushs(); assert.equal(p.length, 1); assert.equal(p[0].priority, "0"); assert.match(p[0].message, /de nouveau reussi/); ok("taches : echec alerte, rafale contenue a 1/h, retour annonce"); raz();
// 15. une tache muette : alerte a la minute 30, rappel 6 h plus tard seulement, reprise annoncee
await tick("2026-09-20T05:30:00Z"); p = pushs(); assert.equal(p.length, 1); assert.match(p[0].message, /« purges » n'a pas tourne depuis 26 h 30/); raz();
await tick("2026-09-20T06:30:00Z"); assert.equal(pushs().filter((x) => /purges/.test(x.message)).length, 0); raz();
await tick("2026-09-20T11:30:00Z"); assert.equal(pushs().filter((x) => /purges/.test(x.message)).length, 1); raz();
await signal({ env: "production", type: "tache", nom: "purges", ok: true }, undefined, "2026-09-20T12:00:00Z");
p = pushs(); assert.equal(p.length, 1); assert.match(p[0].message, /« purges » a repris/); ok("tache muette : alerte, rappel a 6 h, reprise annoncee"); raz();
// 16. anomalie du test : priorite normale
await signal({ env: "test", type: "anomalie", nom: "courriel", ok: false, detail: "envoi refuse" }, undefined, "2026-09-20T12:00:00Z");
p = pushs(); assert.equal(p[0].priority, "0"); assert.match(p[0].message, /Anomalie « courriel »/); ok("anomalie du test : priorite normale"); raz();
// 17. echeances : domaine dans 20 j -> alerte hebdomadaire puis quotidienne ; RDAP en panne -> derniere lecture
rdap.date = "2026-10-10";
db.prepare("CREATE TABLE IF NOT EXISTS echeances (cle TEXT PRIMARY KEY, nom TEXT, date TEXT, source TEXT, verifie TEXT, derniere_alerte TEXT)").run();
db.prepare("INSERT OR REPLACE INTO echeances (cle, nom, date, source) VALUES ('scaleway', 'ancienne ligne unique', '2027-09-16', 'x')").run(); // [lot 6] ligne perimee
await verifierEcheances(env, new Date("2026-09-20T06:00:00Z")); p = pushs(); assert.equal(p.length, 1); assert.equal(p[0].priority, "1"); assert.match(p[0].message, /cursusconnect.com : expire dans 19 jour/); raz();
await verifierEcheances(env, new Date("2026-09-21T06:00:00Z")); assert.equal(pushs().length, 0); raz();
await verifierEcheances(env, new Date("2026-09-27T06:00:00Z")); assert.equal(pushs().length, 1); raz();
await verifierEcheances(env, new Date("2026-10-04T06:00:00Z")); assert.equal(pushs().length, 1); raz();
await verifierEcheances(env, new Date("2026-10-05T06:00:00Z")); assert.equal(pushs().length, 1); raz();
rdap.ko = true; await verifierEcheances(env, new Date("2026-10-06T06:00:00Z")); p = pushs(); assert.equal(p.length, 1); assert.match(p[0].message, /expire dans 3 jour/); rdap.ko = false; raz(); // 10.10 00:00 - 06.10 06:00 = 3,75 j
assert.equal(ligne("SELECT COUNT(*) AS c FROM echeances").c, 8); // [lot 6] 5 echeances fixes + le domaine ; [lot 10] + le jeton Cloudflare ; [1.639.0] + la cle des domaines
assert.equal(ligne("SELECT COUNT(*) AS c FROM echeances WHERE cle = 'scaleway'").c, 0);
assert.deepEqual(db.prepare("SELECT cle, date FROM echeances WHERE cle NOT LIKE 'domaine:%' ORDER BY cle").all().map((x) => `${x.cle}=${x.date}`),
  ["carte-ovh=2027-02-28", "cloudflare-deploiement=2027-10-04", "github=2027-09-19", "scaleway-domaines=2027-11-08", "scaleway-production=2027-09-15", "scaleway-test=2027-08-22", "scaleway-vigie=2027-09-19"]);
ok("echeances : preavis 30 j, hebdomadaire puis quotidien, RDAP en panne tolere ; registre a 5 lignes fixes, ligne perimee retiree"); raz();
// 18. tableau de bord : ferme, protege, echappe
const req = (auth) => new Request("https://vigie/", { headers: auth ? { Authorization: auth } : {} });
assert.equal((await tableau(req(), { ...env, VIGIE_TABLEAU_MDP: "" }, new Date("2026-09-20T12:00:00Z"))).status, 404);
let r = await tableau(req(), env, new Date("2026-09-20T12:00:00Z")); assert.equal(r.status, 401); assert.match(r.headers.get("WWW-Authenticate"), /Basic/);
r = await tableau(req("Basic " + btoa("lsd:faux")), env, new Date("2026-09-20T12:00:00Z")); assert.equal(r.status, 401);
await signal({ env: "test", type: "anomalie", nom: "stockage", ok: false, detail: "<script>alert(1)</script>" }, undefined, "2026-09-20T12:05:00Z");
r = await tableau(req("Basic " + btoa("lsd:mdp")), env, new Date("2026-09-20T12:10:00Z")); assert.equal(r.status, 200);
const html = await r.text(); assert.match(html, /production/); assert.match(html, /Échéances/); assert.match(html, /cursusconnect.com/); assert.match(html, /purges/);
assert.ok(!html.includes("<script>alert(1)</script>") && html.includes("&lt;script&gt;")); assert.equal(r.headers.get("Cache-Control"), "no-store");
ok("tableau : 404 sans mot de passe, 401 sinon, contenu echappe, jamais en cache"); raz();
// 19. fetch : routes inconnues en 404
assert.equal((await w.fetch(new Request("https://vigie/autre"), env)).status, 404); ok("fetch : route inconnue en 404");
// 20. preuve de vie et menage a 06:00 : mesures de plus de 7 jours effacees
db.prepare("INSERT INTO mesures (env, heure, n, ko, ms_total, ms_max) VALUES ('production', '2026-09-01T00:00Z', 1, 0, 100, 100)").run();
await tick("2026-09-21T06:00:00Z"); p = pushs().filter((x) => x.priority === "-2"); assert.equal(p.length, 1); assert.match(p[0].message, /Production : en service/);
assert.equal(ligne("SELECT COUNT(*) AS c FROM mesures WHERE heure < '2026-09-10'").c, 0); ok("preuve de vie muette, menage des mesures"); raz();
// 21. abonnement : CORS, fermeture sans cle, forme d'adresse, double consentement
const reqAb = (chemin, methode = "GET", corps) => new Request("https://vigie.test" + chemin, { method: methode,
  headers: { "Content-Type": "application/json", Origin: "https://status.cursusconnect.com" }, body: corps === undefined ? undefined : JSON.stringify(corps) });
const ab = (chemin, methode, corps, iso, e = env) => abonnement(reqAb(chemin, methode, corps), e, new Date(iso));
let rep = await ab("/abonnement", "OPTIONS", undefined, "2026-09-21T07:01:00Z");
assert.equal(rep.status, 204); assert.equal(rep.headers.get("Access-Control-Allow-Origin"), "https://status.cursusconnect.com");
assert.equal((await ab("/abonnement", "POST", { email: "a@b.fr" }, "2026-09-21T07:01:00Z", { ...env, SCW_TEM_CLE: "" })).status, 503);
assert.equal((await ab("/abonnement", "POST", { email: "pas une adresse" }, "2026-09-21T07:01:00Z")).status, 400);
raz(); rep = await ab("/abonnement", "POST", { email: "Directrice@CHU-Exemple.fr" }, "2026-09-21T07:01:00Z");
assert.equal(rep.status, 202); let mm = tems(); assert.equal(mm.length, 1);
assert.equal(mm[0].to[0].email, "directrice@chu-exemple.fr"); assert.equal(mm[0].project_id, "projet-1"); assert.match(mm[0].subject, /confirmez/);
const jeton = /confirmer\?j=([0-9a-f]{48})/.exec(mm[0].text)[1];
assert.equal(ligne("SELECT etat FROM abonnes WHERE email = 'directrice@chu-exemple.fr'").etat, "en_attente");
assert.ok(mm[0].additional_headers.some((h) => h.key === "Reply-To"));
raz(); await ab("/abonnement", "POST", { email: "directrice@chu-exemple.fr" }, "2026-09-21T07:05:00Z"); assert.equal(tems().length, 0);
raz(); await ab("/abonnement", "POST", { email: "directrice@chu-exemple.fr" }, "2026-09-21T07:12:00Z"); mm = tems(); assert.equal(mm.length, 1);
assert.ok(mm[0].text.includes(jeton), "meme jeton a la relance");
ok("abonnement : CORS, 503 sans cle, 400 sur forme, confirmation envoyee, relance limitee a 10 min"); raz();
// 22. confirmation par BOUTON : un antivirus qui suit le lien ne confirme rien
rep = await ab(`/abonnement/confirmer?j=${jeton}`, "GET", undefined, "2026-09-21T07:13:00Z");
assert.equal(rep.status, 200); assert.match(await rep.text(), /<form method="post">/); assert.equal(ligne("SELECT etat FROM abonnes").etat, "en_attente");
assert.match(rep.headers.get("Content-Security-Policy"), /form-action 'self'/);
rep = await ab(`/abonnement/confirmer?j=${jeton}`, "POST", undefined, "2026-09-21T07:14:00Z");
assert.equal(rep.status, 200); assert.equal(ligne("SELECT etat FROM abonnes").etat, "actif");
assert.equal((await ab("/abonnement/confirmer?j=faux", "GET", undefined, "2026-09-21T07:14:00Z")).status, 404);
raz(); await ab("/abonnement", "POST", { email: "directrice@chu-exemple.fr" }, "2026-09-21T07:40:00Z"); assert.equal(tems().length, 0);
ok("confirmation : GET affiche un bouton, POST active, lien faux en 404, abonne actif non relance"); raz();
// 23. une panne de production previent l'abonne, avec desinscription en un clic
reponses["https://prod/api/sante"] = KO; await tick("2026-09-21T08:01:00Z"); await tick("2026-09-21T08:02:00Z");
mm = tems(); assert.equal(mm.length, 1); assert.match(mm[0].subject, /incident en cours/); assert.match(mm[0].text, /Depuis 10:02/);
assert.ok(mm[0].additional_headers.some((h) => h.key === "List-Unsubscribe" && h.value.includes(`desinscrire?j=${jeton}`)));
assert.ok(mm[0].additional_headers.some((h) => h.key === "List-Unsubscribe-Post"));
assert.ok(!/base|503|HTTP/.test(mm[0].text), "aucun detail technique pour le client");
ok("panne de production : l'abonne est prevenu, sans detail technique, desinscription en un clic"); raz();
// 24. rafale : retabli puis nouvelle panne en moins de 10 min -> un seul courriel, le plus recent
reponses["https://prod/api/sante"] = OK; await tick("2026-09-21T08:03:00Z"); await tick("2026-09-21T08:04:00Z"); assert.equal(tems().length, 0);
reponses["https://prod/api/sante"] = KO; await tick("2026-09-21T08:05:00Z"); await tick("2026-09-21T08:06:00Z"); assert.equal(tems().length, 0);
await tick("2026-09-21T08:11:00Z"); assert.equal(tems().length, 0);
await tick("2026-09-21T08:12:00Z"); mm = tems(); assert.equal(mm.length, 1); assert.match(mm[0].subject, /incident en cours/);
reponses["https://prod/api/sante"] = DEG; raz(); await tick("2026-09-21T08:23:00Z"); await tick("2026-09-21T08:24:00Z");
mm = tems(); assert.equal(mm.length, 1); assert.match(mm[0].subject, /dégradé/); assert.match(mm[0].text, /envoi des e-mails/);
reponses["https://prod/api/sante"] = OK; raz(); await tick("2026-09-21T08:35:00Z"); await tick("2026-09-21T08:36:00Z");
mm = tems(); assert.equal(mm.length, 1); assert.match(mm[0].subject, /rétabli/);
ok("rafale fusionnee (un seul courriel, le plus recent), degrade en mots de client, retablissement"); raz();
// 25. le test ne previent jamais les abonnes
reponses["https://test/api/sante"] = "reseau"; await tick("2026-09-21T08:40:00Z"); await tick("2026-09-21T08:45:00Z"); assert.equal(tems().length, 0);
reponses["https://test/api/sante"] = OK; await tick("2026-09-21T08:50:00Z"); await tick("2026-09-21T08:55:00Z"); raz();
ok("test : aucune alerte aux abonnes");
// 26. Scaleway refuse : reessais espaces, abandon signale au PO apres 5 essais
tem.ko = true; reponses["https://prod/api/sante"] = KO; await tick("2026-09-21T09:01:00Z"); await tick("2026-09-21T09:02:00Z");
assert.equal(ligne("SELECT essais FROM envois WHERE genre = 'etat'").essais, 1);
for (const iso of ["2026-09-21T09:08:00Z", "2026-09-21T09:19:00Z", "2026-09-21T09:35:00Z", "2026-09-21T09:56:00Z"]) await tick(iso);
assert.equal(ligne("SELECT statut FROM envois WHERE genre = 'etat'").statut, "abandon");
assert.ok(pushs().some((x) => /apres 5 essais/.test(x.message) && x.priority === "1"));
tem.ko = false; reponses["https://prod/api/sante"] = OK; await tick("2026-09-21T10:01:00Z"); await tick("2026-09-21T10:02:00Z");
ok("Scaleway en echec : 5 essais espaces, puis abandon signale au PO"); raz();
// 27. desinscription : GET = bouton, POST (ou clic de la messagerie) = adresse effacee
rep = await ab(`/abonnement/desinscrire?j=${jeton}`, "GET", undefined, "2026-09-21T10:05:00Z");
assert.match(await rep.text(), /Me désinscrire/); assert.equal(ligne("SELECT COUNT(*) AS c FROM abonnes").c, 1);
rep = await ab(`/abonnement/desinscrire?j=${jeton}`, "POST", undefined, "2026-09-21T10:05:30Z");
assert.equal(rep.status, 200); assert.equal(ligne("SELECT COUNT(*) AS c FROM abonnes").c, 0);
assert.match(await (await ab(`/abonnement/desinscrire?j=${jeton}`, "GET", undefined, "2026-09-21T10:06:00Z")).text(), /Déjà désinscrit/);
ok("desinscription : bouton, puis adresse effacee"); raz();
// 28. RGPD : une inscription jamais confirmee s'efface apres 48 h ; le tableau compte les abonnes
await ab("/abonnement", "POST", { email: "oubli@exemple.fr" }, "2026-09-21T10:10:00Z");
await tick("2026-09-23T06:00:00Z"); assert.equal(ligne("SELECT COUNT(*) AS c FROM abonnes WHERE email = 'oubli@exemple.fr'").c, 1);
await tick("2026-09-24T06:00:00Z"); assert.equal(ligne("SELECT COUNT(*) AS c FROM abonnes WHERE email = 'oubli@exemple.fr'").c, 0);
await ab("/abonnement", "POST", { email: "compte@exemple.fr" }, "2026-09-24T07:00:00Z");
const tb = await (await tableau(new Request("https://vigie/", { headers: { Authorization: "Basic " + btoa("lsd:mdp") } }), env, new Date("2026-09-24T07:01:00Z"))).text();
assert.match(tb, /0 abonné\(s\) actif\(s\) · 1 en attente de confirmation/);
ok("inscription non confirmee effacee apres 48 h ; le tableau compte les abonnes"); raz();

// 29. epreuve quotidienne a 05:50 UTC : les deux environnements, jeton, destinataire, resultat range
raz(); await tick("2026-09-25T05:50:00Z"); let ep = eps(); assert.equal(ep.length, 2);
assert.equal(ep[0].url, "https://prod/api/epreuve"); assert.equal(ep[0].auth, "Bearer jeton-signal"); assert.equal(ep[0].corps.destinataire, "temoin@lifesupportdistribution.fr");
assert.equal(ligne("SELECT ok, reussies, motif FROM epreuves WHERE env = 'production'").ok, 1); assert.equal(pushs().length, 0);
ok("epreuve quotidienne : production et test, jeton et destinataire, aucune alerte quand tout est operant"); raz();
// 30. echec en production : alerte haute qui nomme les reglages en defaut ; pas de repetition le jour meme ; retablissement annonce
epreuve.prod = EP_KO; await tick("2026-09-26T05:50:00Z"); let p2 = pushs(); assert.equal(p2.length, 1); assert.equal(p2[0].priority, "1");
assert.match(p2[0].message, /EPREUVE D'ENVIRONNEMENT EN ECHEC/); assert.match(p2[0].message, /stockage \(PUT 403\)/); assert.match(p2[0].message, /maintenance/); assert.match(p2[0].message, /7\/9/); raz();
await epreuver(env, "production", "https://prod/api/sante", new Date("2026-09-26T09:00:00Z"), "manuelle"); assert.equal(pushs().length, 0); raz();
epreuve.prod = EP_OK; await tick("2026-09-27T05:50:00Z"); p2 = pushs(); assert.equal(p2.length, 1); assert.equal(p2[0].priority, "0"); assert.match(p2[0].message, /de nouveau reussie/);
ok("epreuve en echec : alerte haute nommant les reglages, pas de repetition, retablissement annonce"); raz();
// 31. nouvelle version en production -> epreuve dans la minute, avec le motif ; la premiere version vue ne declenche rien
reponses["https://prod/api/sante"] = { ...OK, corps: { ...OK.corps, version: "1.578.0" } }; await tick("2026-09-27T10:03:00Z");
ep = eps(); assert.equal(ep.length, 1); assert.equal(ligne("SELECT motif FROM epreuves WHERE env = 'production'").motif, "nouvelle version 1.578.0");
raz(); await tick("2026-09-27T10:04:00Z"); assert.equal(eps().length, 0);
ok("nouvelle version : epreuve immediate, une seule fois"); raz();
// 32. produit anterieur (404) ou vigie sans destinataire : verdict explicite, pas de plantage
epreuve.prod = "404"; await tick("2026-09-28T05:50:00Z"); p2 = pushs(); assert.ok(p2.some((x) => /route absente/.test(x.message)));
epreuve.prod = EP_OK; raz(); await epreuver({ ...env, VIGIE_SIGNAL_JETON: "" }, "production", "https://prod/api/sante", new Date("2026-09-28T06:00:00Z"), "x"); assert.equal(eps().length, 0);
ok("route absente : verdict explicite ; sans jeton : rien n'est appele"); raz();
await tick("2026-09-29T05:50:00Z"); raz();
// 33. le tableau et la preuve de vie rendent compte de l'epreuve
const tb2 = await (await tableau(new Request("https://vigie/tableau", { headers: { Authorization: "Basic " + btoa("lsd:mdp") } }), env, new Date("2026-09-29T07:01:00Z"))).text();
assert.match(tb2, /Épreuve d'environnement/); assert.match(tb2, /9\/9/);
await tick("2026-09-29T06:00:00Z"); const pv = pushs().find((x) => x.priority === "-2"); assert.match(pv.message, /Epreuve production : ok 9\/9/);
ok("tableau et preuve de vie : l'epreuve y figure"); raz();

// 34. la racine ne demande jamais de mot de passe (apercu de l'editeur Cloudflare, piege n.33)
let rr = await w.fetch(new Request("https://vigie/"), env);
assert.equal(rr.status, 404); assert.equal(rr.headers.get("WWW-Authenticate"), null);
rr = await w.fetch(new Request("https://vigie/tableau"), env); assert.equal(rr.status, 401);
rr = await w.fetch(new Request("https://vigie/tableau", { headers: { Authorization: "Basic " + btoa("lsd:mdp") } }), env);
assert.equal(rr.status, 200);
ok("tableau sous /tableau ; la racine repond 404 sans demander de mot de passe");

// 36. [lot 6, P1-07] la sauvegarde hors site : silence normal d'une semaine, alerte au-dela de 8 jours
await signal({ env: "production", type: "tache", nom: "sauvegarde-hors-site", ok: true, detail: "sauvegarde #16" }, undefined, "2026-10-05T04:10:00Z");
raz(); await tick("2026-10-12T23:30:00Z"); assert.equal(pushs().filter((x) => /sauvegarde-hors-site/.test(x.message)).length, 0); // 7 j 19 h 20 : normal
raz(); await tick("2026-10-13T04:30:00Z"); p = pushs().filter((x) => /sauvegarde-hors-site/.test(x.message));
assert.equal(p.length, 1); assert.equal(p[0].priority, "1"); assert.match(p[0].message, /n'a pas tourne depuis 192 h 20 \(attendu : moins de 192 h\)/);
raz(); await signal({ env: "production", type: "tache", nom: "sauvegarde-hors-site", ok: false, detail: "restauration en echec" }, undefined, "2026-10-13T05:00:00Z");
p = pushs(); assert.equal(p.length, 1); assert.match(p[0].message, /« sauvegarde-hors-site » a echoue/); assert.match(p[0].message, /restauration en echec/);
ok("sauvegarde hors site : silence d'une semaine normal, alerte au-dela de 8 jours, echec signale"); raz();
// 37. [lot 6, P2-04] la carte bancaire OVH : preavis de 30 jours
await verifierEcheances(env, new Date("2027-01-27T06:00:00Z")); assert.equal(pushs().filter((x) => /Carte bancaire/.test(x.message)).length, 0); raz();
await verifierEcheances(env, new Date("2027-01-28T06:00:00Z")); p = pushs().filter((x) => /Carte bancaire/.test(x.message));
assert.equal(p.length, 1); assert.match(p[0].message, /expire dans 30 jour\(s\), le 28\/02\/2027/); ok("carte bancaire OVH : rien a 31 jours, alerte a 30 jours"); raz();
// 38. [lot 6, P3-02] Pushover en panne pendant une panne de production : l'abonne est prevenu quand meme
db.prepare("INSERT INTO abonnes (email, jeton, etat, cree, confirme) VALUES ('suivi@exemple.fr', 'j-suivi', 'actif', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')").run();
reponses["https://prod/api/sante"] = KO; raz(); await tick("2027-02-01T10:01:00Z");
globalThis.PUSHOVER_KO = true; await assert.rejects(tick("2027-02-01T10:02:00Z"), /Pushover refuse/);
mm = tems(); assert.equal(mm.length, 1); assert.equal(mm[0].to[0].email, "suivi@exemple.fr"); assert.match(mm[0].subject, /incident en cours/);
assert.equal(db.prepare("SELECT vers FROM transitions WHERE env='production' ORDER BY id DESC LIMIT 1").get().vers, "hors_service");
globalThis.PUSHOVER_KO = false; raz(); await tick("2027-02-01T10:03:00Z"); p = pushs().filter((x) => /HORS SERVICE/.test(x.message));
assert.equal(p.length, 1); assert.match(p[0].message, /alerte differee/);
reponses["https://prod/api/sante"] = OK; await tick("2027-02-01T10:04:00Z"); await tick("2027-02-01T10:05:00Z");
ok("Pushover en panne : transition journalisee, abonne prevenu, alerte rejouee ensuite"); raz();
// 39. [lot 10, P2-03] a 06:05 UTC, la vigie demande a GitHub le controle de conformite,
//     une seule fois ; le releve reste aux minutes 07, 22, 37, 52
reponses["https://prod/api/sante"] = OK; reponses["https://test/api/sante"] = OK;
raz(); await tick("2027-02-02T06:04:00Z"); assert.equal(appels.filter((a) => a.url.includes("vigie-conformite.yml")).length, 0);
raz(); await tick("2027-02-02T06:05:00Z"); let gh = appels.filter((a) => a.url.includes("api.github.com"));
assert.equal(gh.length, 1); assert.match(gh[0].url, /\/repos\/lifesupportdistribution\/cursus-connect-etat\/actions\/workflows\/vigie-conformite\.yml\/dispatches$/);
assert.equal(JSON.parse(gh[0].o.body).ref, "main"); assert.equal(gh[0].o.headers.Authorization, "Bearer g");
raz(); await tick("2027-02-02T06:06:00Z"); assert.equal(github(), 0);
raz(); await tick("2027-02-02T06:07:00Z"); gh = appels.filter((a) => a.url.includes("api.github.com")); assert.equal(gh.length, 1); assert.match(gh[0].url, /releve\.yml/);
ok("06:05 UTC : controle de conformite demande a GitHub une seule fois ; releve inchange"); raz();
// 40. [lot 10, P2-03] le tableau dit QUEL code tourne : etiquette du depot, version sans etiquette, liaison absente
const pageAvec = async (e) => (await tableau(new Request("https://vigie/tableau", { headers: { Authorization: "Basic " + btoa("lsd:mdp") } }), e, new Date("2027-02-02T07:00:00Z"))).text();
let tv = await pageAvec({ ...env, VERSION_CODE: { id: "0f1e2d3c-aaaa-bbbb-cccc-111122223333", tag: "f824f2b68f-0a1b2c3d4e", timestamp: "2027-02-01T09:00:00Z" } });
assert.match(tv, /Code en service/); assert.match(tv, /étiquette f824f2b68f-0a1b2c3d4e · version 0f1e2d3c du 01\/02 10:00 · déployée depuis le dépôt/);
assert.doesNotMatch(tv, /hors du dépôt/);
tv = await pageAvec({ ...env, VERSION_CODE: { id: "9f8e7d6c-aaaa-bbbb-cccc-111122223333", tag: "", timestamp: "2027-02-01T10:00:00Z" } });
assert.match(tv, /version 9f8e7d6c du 01\/02 11:00 SANS étiquette : déployée hors du dépôt/);
tv = await pageAvec({ ...env, VERSION_CODE: { id: "1", tag: "<script>", timestamp: "" } }); assert.match(tv, /étiquette &lt;script&gt;/);
tv = await pageAvec(env); assert.match(tv, /métadonnées de version absentes/);
ok("tableau : etiquette du code en service ; version sans etiquette et liaison absente signalees ; texte echappe"); raz();
// 41. [lot 10, P2-03] le jeton Cloudflare de deploiement : preavis de 30 jours
await verifierEcheances(env, new Date("2027-09-02T06:00:00Z")); assert.equal(pushs().filter((x) => /Jeton Cloudflare/.test(x.message)).length, 0); raz();
await verifierEcheances(env, new Date("2027-09-03T06:00:00Z")); p = pushs().filter((x) => /Jeton Cloudflare/.test(x.message));
assert.equal(p.length, 1); assert.equal(p[0].priority, "1"); assert.match(p[0].message, /Jeton Cloudflare de deploiement de la vigie : expire dans 30 jour\(s\), le 04\/10\/2027/);
ok("jeton Cloudflare de deploiement : rien a 31 jours, alerte a 30 jours"); raz();
// 42. [produit 1.605.0] la tache du matin des envois automatiques : muette au-dela de 26 h
await signal({ env: "production", type: "tache", nom: "envois-auto", ok: true, detail: "envois automatiques faits" }, undefined, "2027-11-01T05:00:00Z"); raz();
await tick("2027-11-02T06:30:00Z"); assert.equal(pushs().filter((x) => /envois-auto/.test(x.message)).length, 0); raz(); // 25 h 30 : normal
await tick("2027-11-02T07:30:00Z"); p = pushs().filter((x) => /envois-auto/.test(x.message));
assert.equal(p.length, 1); assert.match(p[0].message, /« envois-auto » n'a pas tourne depuis 26 h 30 \(attendu : moins de 26 h\)/);
ok("envois automatiques : rien a 25 h 30, alerte a 26 h 30"); raz();
// 42 bis. [produit 1.690.0, C-194] les taches horaires : agendas, notes Moodle, fin de formation
for (const nom of ["agendas", "lti"]) {
  await signal({ env: "production", type: "tache", nom, ok: true, detail: "" }, undefined, "2027-11-02T08:00:00Z"); raz();
  await tick("2027-11-02T10:30:00Z"); assert.equal(pushs().filter((x) => x.message.includes(`« ${nom} »`)).length, 0); raz(); // 2 h 30 : normal
  await tick("2027-11-02T11:30:00Z"); p = pushs().filter((x) => x.message.includes(`« ${nom} »`));
  assert.equal(p.length, 1); assert.match(p[0].message, /n'a pas tourne depuis 3 h 30 \(attendu : moins de 3 h\)/);
  db.prepare("DELETE FROM signaux WHERE nom = ?").run(nom); raz();
}
// fin de formation : deux passages par jour qui agissent (8 h, 18 h) ; les 14 h de la nuit ne sont pas une panne
await signal({ env: "production", type: "tache", nom: "fin-formation", ok: true, detail: "" }, undefined, "2027-11-02T17:05:00Z"); raz();
await tick("2027-11-03T07:30:00Z"); assert.equal(pushs().filter((x) => x.message.includes("« fin-formation »")).length, 0); raz();
await tick("2027-11-03T10:30:00Z"); p = pushs().filter((x) => x.message.includes("« fin-formation »"));
assert.equal(p.length, 1); assert.match(p[0].message, /attendu : moins de 17 h/); db.prepare("DELETE FROM signaux WHERE nom = 'fin-formation'").run();
ok("taches horaires (agendas, Moodle) : rien a 2 h 30, alerte a 3 h 30 ; fin de formation : rien apres une nuit, alerte au-dela de 17 h"); raz();
// 43. [module 2, S-2] l'abonnement dans la langue de la page : allemand de bout en bout
db.prepare("DELETE FROM abonnes").run(); db.prepare("DELETE FROM envois").run(); db.prepare("DELETE FROM compteurs").run();
reponses["https://prod/api/sante"] = OK; reponses["https://test/api/sante"] = OK;
raz(); rep = await ab("/abonnement", "POST", { email: "leitung@spital.example", langue: "de" }, "2027-11-03T08:00:00Z");
assert.equal(rep.status, 202); mm = tems(); assert.equal(mm.length, 1);
assert.equal(mm[0].subject, "Cursus Connect — bestätigen Sie Ihr Abonnement für Störungsmeldungen"); assert.equal(mm[0].from.name, "Cursus Connect — Dienststatus");
assert.match(mm[0].text, /Um das Abonnement zu aktivieren/); assert.match(mm[0].html, /Cursus Connect — Dienststatus/);
const jetonDe = /confirmer\?j=([0-9a-f]{48})&l=de/.exec(mm[0].text)[1];
assert.equal(ligne("SELECT langue FROM abonnes WHERE email = 'leitung@spital.example'").langue, "de");
ok("S-2 : inscription en allemand, confirmation en allemand (sujet, expediteur, texte), langue gardee avec l'adresse");
let page = await (await ab(`/abonnement/confirmer?j=${jetonDe}`, "GET", undefined, "2027-11-03T08:01:00Z")).text();
assert.match(page, /<html lang="de">/); assert.match(page, /Abonnement bestätigen/); assert.match(page, /<b>leitung@spital\.example<\/b>/);
page = await (await ab(`/abonnement/confirmer?j=${jetonDe}`, "POST", undefined, "2027-11-03T08:02:00Z")).text(); assert.match(page, /Abonnement bestätigt/);
page = await (await ab("/abonnement/confirmer?j=faux&l=en", "GET", undefined, "2027-11-03T08:02:00Z")).text(); assert.match(page, /Invalid or expired link/); assert.match(page, /<html lang="en">/);
ok("pages de confirmation dans la langue de l'abonne ; lien inconnu dans la langue du lien");
db.prepare("INSERT INTO abonnes (email, jeton, etat, cree, confirme) VALUES ('ancien@exemple.fr', 'j-ancien', 'actif', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')").run();
raz(); reponses["https://prod/api/sante"] = KO; await tick("2027-11-03T09:01:00Z"); await tick("2027-11-03T09:02:00Z");
mm = tems(); assert.equal(mm.length, 2);
const de = mm.find((x) => x.to[0].email === "leitung@spital.example"), fr = mm.find((x) => x.to[0].email === "ancien@exemple.fr");
assert.equal(de.subject, "Cursus Connect — laufende Störung"); assert.match(de.text, /Seit 10:02 \(mitteleuropäische Zeit\) antwortet Cursus Connect nicht normal/);
assert.match(de.text, /Abmelden: https:\/\/vigie\.test\/abonnement\/desinscrire\?j=.+&l=de/);
assert.ok(de.additional_headers.some((h) => h.key === "List-Unsubscribe" && /&l=de>$/.test(h.value)));
assert.equal(fr.subject, "Cursus Connect — incident en cours"); assert.match(fr.text, /Depuis 10:02 \(heure de Paris\)/); assert.match(fr.text, /Se désinscrire : https:/);
ok("panne : courriel en allemand pour l'abonne allemand, en francais pour l'abonne anterieur (langue absente)");
raz(); reponses["https://prod/api/sante"] = OK; await tick("2027-11-03T09:13:00Z"); await tick("2027-11-03T09:14:00Z");
mm = tems(); const deR = mm.find((x) => x.to[0].email === "leitung@spital.example");
assert.equal(deR.subject, "Cursus Connect — Dienst wiederhergestellt"); assert.match(deR.text, /nach 12 Min\. Störung/);
page = await (await ab(`/abonnement/desinscrire?j=${jetonDe}`, "GET", undefined, "2027-11-03T09:20:00Z")).text(); assert.match(page, /Abmelden/);
page = await (await ab(`/abonnement/desinscrire?j=${jetonDe}`, "POST", undefined, "2027-11-03T09:21:00Z")).text(); assert.match(page, /Abmeldung erfolgt/);
ok("retablissement et desinscription en allemand ; adresse effacee"); raz();

// 44. [module 2, E-1 a E-4] les parcours d'un utilisateur, chaque heure a la minute 41
const app = { stockage: {}, put: 200, login: 200, portail: 200, appels: [] };
globalThis.fetch = (f => async (u, o = {}) => {
  const url = String(u), m = (o.method || "GET").toUpperCase();
  const rep = (corps, status = 200, h = {}) => new Response(JSON.stringify(corps), { status, headers: { "content-type": "application/json", ...h } });
  if (url.startsWith("https://s3.test/")) {
    app.appels.push({ url, m, o });
    if (m === "PUT") { if (app.put !== 200) return new Response("", { status: app.put }); app.stockage.objet = o.body; app.stockage.type = o.headers["Content-Type"]; return new Response("", { status: 200 }); }
    return new Response(app.stockage.objet || "", { status: app.stockage.objet ? 200 : 404 });
  }
  if (!url.startsWith("https://prod/api/") || url.startsWith("https://prod/api/sante") || url.startsWith("https://prod/api/epreuve")) return f(u, o);
  app.appels.push({ url, m, o, corps: o.body ? JSON.parse(o.body) : null });
  const chemin = url.slice("https://prod".length);
  if (chemin === "/api/auth/login") {
    const c = JSON.parse(o.body), portail = c.email === "sonde.portail@trois-lacs.example";
    if ((portail ? app.portail : app.login) !== 200) return rep({ ok: false, erreur: "identifiants" }, 401);
    return rep({ ok: true, data: {} }, 200, { "set-cookie": `cc_session=${portail ? "jeton-portail" : "jeton-equipe"}; Path=/; HttpOnly; Secure; SameSite=Lax` });
  }
  if (chemin === "/api/auth/logout") return rep({ ok: true });
  if (chemin === "/api/auth/session") return rep({ ok: true, data: { compte: { email: "sonde.vigie@trois-lacs.example" }, centre: { code: "ten-trois-lacs" } } });
  if (chemin === "/api/v1/collections/sessions-formation?limite=5") return rep({ ok: true, data: { lignes: [{ id: "s1" }], suivant: null } });
  if (chemin === "/api/v1/fichiers" && app.appels.at(-1).corps && app.appels.at(-1).corps.abandon) return rep({ ok: true, data: { id: app.appels.at(-1).corps.abandon, abandonne: true } });
  if (chemin === "/api/v1/fichiers") return rep({ ok: true, data: { id: "fic-sonde", urlEnvoi: "https://s3.test/put", mime: "text/csv", nouveau: true } });
  if (chemin === "/api/v1/fichiers/fic-sonde") return rep({ ok: true, data: { id: "fic-sonde", url: "https://s3.test/get" } });
  if (chemin === "/api/v1/portail/donnees") return rep({ ok: true, data: { personneId: "p-sonde" } });
  return rep({ ok: false }, 404);
})(globalThis.fetch);
const envP = { ...env, SONDE_EQUIPE_EMAIL: "sonde.vigie@trois-lacs.example", SONDE_EQUIPE_MDP: "secret-equipe", SONDE_PORTAIL_EMAIL: "sonde.portail@trois-lacs.example", SONDE_PORTAIL_MDP: "secret-portail" };
const versApp = () => app.appels.filter((a) => a.url.startsWith("https://prod/api/"));
reponses["https://prod/api/sante"] = OK; reponses["https://test/api/sante"] = OK;
app.appels = []; raz(); await tick("2027-11-04T10:40:00Z", envP); assert.equal(versApp().length, 0);
await tick("2027-11-04T10:41:00Z", envP);
const pr = (nom) => ligne("SELECT * FROM parcours WHERE nom = ?", nom);
assert.deepEqual(["connexion", "lecture", "fichier", "portail"].map((x) => pr(x).ok), [1, 1, 1, 1]); assert.equal(pushs().length, 0);
ok("minute 41 : les quatre parcours reussis (rien a la minute 40), aucune alerte");
assert.ok(versApp().every((a) => a.o.headers.Origin === "https://prod"));
const avecCookie = versApp().filter((a) => !a.url.endsWith("/api/auth/login"));
assert.ok(avecCookie.every((a) => /^cc_session=jeton-(equipe|portail)$/.test(a.o.headers.Cookie)));
assert.equal(JSON.parse(versApp()[0].o.body).motDePasse, "secret-equipe");
ok("chaque requete porte l'origine de l'application et la session de la sonde ; mot de passe lu dans le secret");
const decl = versApp().find((a) => a.url.endsWith("/api/v1/fichiers") && a.corps && a.corps.magasin);
assert.equal(decl.corps.magasin, "envois"); assert.equal(decl.corps.mime, "text/csv"); assert.equal(app.stockage.type, "text/csv");
assert.ok(versApp().some((a) => a.corps && a.corps.abandon === "fic-sonde")); assert.equal(versApp().filter((a) => a.url.endsWith("/api/auth/logout")).length, 2);
ok("fichier : declare au magasin transitoire, depose (type signe), relu, puis retire ; deux sessions fermees");
app.put = 403; app.appels = []; raz(); await tick("2027-11-04T11:41:00Z", envP);
assert.equal(pr("fichier").ok, 0); assert.equal(pr("fichier").echecs, 1); assert.equal(pr("fichier").etape, "depot"); assert.equal(pushs().length, 0);
assert.ok(versApp().some((a) => a.corps && a.corps.abandon === "fic-sonde"));
ok("depot refuse : un echec compte, pas d'alerte ; la declaration est quand meme retiree");
raz(); await tick("2027-11-04T12:41:00Z", envP); p = pushs(); assert.equal(p.length, 1); assert.equal(p[0].priority, "0");
assert.equal(p[0].message, "PARCOURS « fichier » EN ECHEC (2 passages d'affilee) : etape depot — stockage HTTP 403.");
raz(); await tick("2027-11-04T13:41:00Z", envP); assert.equal(pushs().length, 0);
ok("E-4 : deux echecs d'affilee, une alerte de priorite normale ; le troisieme ne repete pas");
app.put = 200; raz(); await tick("2027-11-04T14:41:00Z", envP); p = pushs(); assert.equal(p.length, 1); assert.match(p[0].message, /Parcours « fichier » de nouveau reussi a 15:41/);
ok("retour du parcours : un message");
app.login = 401; app.appels = []; raz(); await tick("2027-11-04T15:41:00Z", envP);
assert.equal(pr("connexion").ok, 0); assert.match(pr("connexion").detail, /HTTP 401 \(identifiants\)/); assert.equal(pr("portail").ok, 1);
assert.equal(pr("lecture").ok, null); assert.equal(pr("lecture").detail, "non joué : connexion en échec"); assert.equal(pr("fichier").echecs, 0);
assert.equal(versApp().filter((a) => a.url.includes("/api/v1/collections") || a.url.endsWith("/api/v1/fichiers")).length, 0);
ok("connexion refusee : lecture et fichier non joues (dit), le portail est joue a part");
raz(); await tick("2027-11-04T16:41:00Z", envP); p = pushs(); assert.equal(p.length, 1); assert.match(p[0].message, /PARCOURS « connexion » EN ECHEC/);
ok("connexion refusee deux fois : UNE alerte (la connexion), pas une par parcours non joue");
app.login = 200; raz(); await tick("2027-11-04T17:41:00Z", envP); assert.equal(pr("connexion").ok, 1); assert.equal(pr("lecture").ok, 1);
reponses["https://prod/api/sante"] = KO; await tick("2027-11-04T18:39:00Z", envP); await tick("2027-11-04T18:40:00Z", envP);
app.appels = []; raz(); await tick("2027-11-04T18:41:00Z", envP); assert.equal(versApp().length, 0);
ok("production en panne : les parcours ne sont pas joues (la panne a deja alerte)");
reponses["https://prod/api/sante"] = OK; await tick("2027-11-04T18:50:00Z", envP); await tick("2027-11-04T18:51:00Z", envP);
app.appels = []; raz(); await tick("2027-11-04T19:41:00Z"); assert.equal(versApp().length, 0);
let tp = await (await tableau(new Request("https://vigie/tableau", { headers: { Authorization: "Basic " + btoa("lsd:mdp") } }), env, new Date("2027-11-04T19:45:00Z"))).text();
assert.match(tp, /Parcours d'un utilisateur — Trois-Lacs/); assert.match(tp, /Non configuré : compte « Sonde vigie »/);
tp = await (await tableau(new Request("https://vigie/tableau", { headers: { Authorization: "Basic " + btoa("lsd:mdp") } }), envP, new Date("2027-11-04T19:45:00Z"))).text();
assert.doesNotMatch(tp, /Non configuré/); assert.match(tp, /<td>fichier<\/td><td style="color:#1d7a46;font-weight:600">réussi/); assert.match(tp, /<td>connexion<\/td>[\s\S]*?<td>6\/8<\/td>/); assert.match(tp, /<td>lecture<\/td>[\s\S]*?<td>6\/6<\/td>/);
ok("sans comptes sonde : rien n'est joue, le tableau le dit ; avec : verdict, duree et reussites sur 24 h");
await tick("2027-11-12T06:00:00Z", envP); assert.equal(ligne("SELECT COUNT(*) AS n FROM parcours_journal WHERE t < '2027-11-05'").n, 0);
ok("menage : les passages de plus de 7 jours sont effaces"); raz();
// 35. erreur GitHub n'empeche pas la sonde
globalThis.fetch = (f => async (u, o) => u.startsWith("https://api.github.com") ? new Response("nope", { status: 401 }) : f(u, o))(globalThis.fetch);
await assert.rejects(tick("2026-09-30T12:22:00Z"), /dispatch refuse : HTTP 401/); ok("GitHub en echec : invocation en echec, sonde quand meme faite");
assert.equal(n, SCENARIOS_ATTENDUS, `banc : ${n} scenarios joues, ${SCENARIOS_ATTENDUS} attendus`);
console.log(`banc : ${n} scenarios passes (${SCENARIOS_ATTENDUS} attendus)`);
