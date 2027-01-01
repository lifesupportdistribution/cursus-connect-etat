// Cursus Connect - vigie (Worker Cloudflare). Chantier sante et alertes, lots F et V3.
//
// Chaque minute :
//   1. sonde la production (SONDE_PRODUCTION_URL) et, aux minutes multiples de 5,
//      le test (SONDE_TEST_URL, facultatif) ; mesure la duree de reponse ;
//   2. ne declare un changement d'etat qu'apres CONFIRMATIONS releves identiques
//      d'affilee ; une alerte Pushover par transition, un rappel par heure tant
//      que la panne dure (production seulement) ; chaque transition est journalisee ;
//   3. aux minutes 07, 22, 37, 52, demande a GitHub le releve de releve.yml
//      (workflow_dispatch), qui tient l'historique et la page d'etat publique ;
//   4. a la minute 30 de chaque heure, verifie que les taches planifiees du
//      produit ont donne signe de vie (purges, sauvegardes) ;
//   5. a 05:50 UTC, joue l'EPREUVE D'ENVIRONNEMENT du produit (POST /api/epreuve,
//      lot 1.577.0) sur la production puis sur le test : chaque reglage est EXERCE
//      (stockage ecrit/relu/efface, courriel temoin envoye, URL de maintenance, console).
//      Elle est rejouee des qu'une NOUVELLE VERSION apparait sur un environnement :
//      c'est la garantie « ce qui est teste en test fonctionne en production ».
//   6. a 06:00 UTC, verifie les echeances (cles, jetons, domaine) et envoie une
//      preuve de vie muette ;
//   7. [lot 10, P2-03] a 06:05 UTC, demande a GitHub le CONTROLE DE CONFORMITE
//      (vigie-conformite.yml) : la version active de ce Worker doit porter
//      l'etiquette du depot, c'est-a-dire avoir ete deployee par vigie-deployer.yml.
//   8. [module 2, decisions PO E-1 a E-4 du 20.10.2026] a la minute 41 de chaque heure, joue
//      les PARCOURS d'un utilisateur sur la production, avec deux comptes sonde du centre de
//      demonstration Trois-Lacs : connexion, lecture, fichier (deposer, relire, retirer) et
//      portail etudiant. Deux echecs d'affilee d'un parcours : alerte de priorite normale ;
//      son retour : un message. La page publique n'en dit rien (elle suit le bulletin).
//
// Et sur demande (fetch) :
//   POST /signal   le produit se signale lui-meme (taches, anomalies) ; jeton Bearer
//   GET  /tableau  le tableau de bord de l'exploitant ; authentification Basic. Pas a la
//                  racine : l'apercu de l'editeur Cloudflare ouvre la racine, et la fenetre
//                  de connexion bloquait tout l'onglet (piege n.33). La racine repond 404.
//   POST /abonnement                 inscription aux alertes d'incident (double consentement)
//   GET|POST /abonnement/confirmer   confirmation (bouton : un antivirus qui suit le lien ne confirme rien)
//   GET|POST /abonnement/desinscrire desinscription en un clic (RFC 8058) ; l'adresse est effacee
//
// Aucun secret ni adresse dans ce fichier : tout vient des variables du Worker.
//   SONDE_PRODUCTION_URL  texte    bulletin public de la production
//   SONDE_TEST_URL        texte    bulletin du test (absent = pas de sonde test)
//   GITHUB_JETON          secret   jeton fin, depot cursus-connect-etat seul, Actions RW
//   PUSHOVER_JETON        secret   jeton de l'application Pushover
//   PUSHOVER_UTILISATEUR  secret   cle d'utilisateur Pushover
//   VIGIE_SIGNAL_JETON    secret   partage avec le produit (Vercel) ; absent = /signal ferme
//                                  et epreuve d'environnement non jouee
//   EPREUVE_DESTINATAIRE  texte    adresse LSD qui recoit le courriel temoin de l'epreuve
//   VIGIE_TABLEAU_MDP     secret   mot de passe du tableau de bord ; absent = tableau ferme
//   SCW_TEM_CLE           secret   cle d'API Scaleway (envoi Transactional Email) ; absent = abonnement ferme
//   SCW_PROJET            texte    identifiant du projet Scaleway qui porte le domaine d'envoi
//   ABONNEMENT_EXPEDITEUR texte    adresse d'envoi, sur le domaine verifie (ex. etat@cursusconnect.com)
//   ABONNEMENT_ORIGINE    texte    origine autorisee a inscrire (https://status.cursusconnect.com)
//   VIGIE_URL             texte    adresse publique de la vigie (liens de confirmation et de desinscription)
//   ETAT                  D1       base "cursus-connect-vigie" (coherence forte :
//                                  KV est a coherence differee, jusqu'a 60 s, ce qui
//                                  ferait doubler les alertes)
//   VERSION_CODE          metadonnees de version (wrangler.toml) : identifiant et
//                                  etiquette de la version en service, au tableau de bord
//   [module 2] PARCOURS (absents = parcours non joues, le tableau de bord le dit) :
//   SONDE_EQUIPE_EMAIL    texte    compte d'equipe « Sonde vigie » de Trois-Lacs (Assistante administrative)
//   SONDE_EQUIPE_MDP      secret   son mot de passe, saisi par le PO dans Cloudflare
//   SONDE_PORTAIL_EMAIL   texte    compte etudiant « Sonde portail » de Trois-Lacs
//   SONDE_PORTAIL_MDP     secret   son mot de passe
//   SONDE_APP_URL         texte    facultatif : adresse de l'application (sinon celle de SONDE_PRODUCTION_URL)
//
// [lot 10, P2-03] DEPLOIEMENT : uniquement par .github/workflows/vigie-deployer.yml
// (banc, wrangler deploy, verification), avec cloudflare/wrangler.toml. Plus de
// copier-coller dans l'editeur Cloudflare : une version qui n'en viendrait pas n'a
// pas d'etiquette, le tableau le dit et le controle du matin echoue.
//
// Etats : ok | degrade | hors_service | injoignable. Priorites Pushover, production :
//   hors_service, injoignable -> 2 (urgence : sonne jusqu'a accuse de reception)
//   degrade, tache en retard ou en echec, anomalie, echeance proche -> 1 (haute)
//   retour a ok -> 0 ; rappel horaire tant que ca dure -> 1
//   test : 0 pour tout, sans rappel. Preuve de vie : -2 (muette).

const DEPOT = "lifesupportdistribution/cursus-connect-etat";
const WORKFLOW = "releve.yml";
const WORKFLOW_CONFORMITE = "vigie-conformite.yml"; // [lot 10, P2-03]
const BRANCHE = "main";
const MINUTES_DECLENCHEMENT = [7, 22, 37, 52];
const MINUTE_TACHES = 30;
const MINUTE_PREUVE_DE_VIE = { h: 6, m: 0 }; // UTC
const MINUTE_EPREUVE = { h: 5, m: 50 };     // UTC, avant la preuve de vie qui en rend compte
const MINUTE_CONFORMITE = { h: 6, m: 5 };   // UTC, hors de la minute chargee de 06:00
const MINUTE_PARCOURS = 41;                 // [module 2, E-2] chaque heure, hors des minutes des releves (07, 22, 37, 52)
const DELAI_PARCOURS_MS = 15000;            // par requete
const ECHECS_ALERTE = 2;                    // [E-4] deux passages en echec d'affilee
const PARCOURS = ["connexion", "lecture", "fichier", "portail"];
const DELAI_EPREUVE_MS = 60000;
const CONFIRMATIONS = 2;        // releves identiques d'affilee avant de changer d'etat
const RAPPEL_MS = 60 * 60 * 1000;
const DELAI_SONDE_MS = 10000;
const HISTORIQUE_URL = `https://raw.githubusercontent.com/${DEPOT}/${BRANCHE}/public/historique.json`;
const FUSEAU = "Europe/Paris";
const MESURES_JOURS = 7;

// Taches planifiees du produit (vercel.json) : delai au-dela duquel leur silence
// est une anomalie. purges : 03:00 UTC chaque jour. sauvegardes : 10:00 et 16:00
// UTC, le plus long silence normal va de 16:00 a 10:00 (18 h).
// [lot 6, P1-07] sauvegarde-hors-site : workflow GitHub du lundi 03:17 UTC (souvent
// en retard de plusieurs heures) ; silence normal d'une semaine, alerte au-dela de
// 8 jours. Le signal part de la derniere etape du workflow, reussi ou non.
// [produit 1.605.0, lot D1 bis] envois-auto : la tache du matin des envois automatiques
// reels (05:00 UTC chaque jour, api/cron/envois.js) ; alerte au-dela de 26 h, comme purges.
// [produit 1.690.0, audit C-194] les trois taches HORAIRES du produit : relecture des agendas (minute 20), reprise des
// notes Moodle (minute 40), fin de formation (minute 5). Alerte apres trois passages manques.
const TACHES = { purges: 26, sauvegardes: 20, "sauvegarde-hors-site": 192, "envois-auto": 26, agendas: 3, lti: 3, "fin-formation": 17 }; // fin-formation ne se signale qu'a 8 h et 18 h (heure du centre) : 14 h de silence la nuit, c'est normal
const RAPPEL_TACHE_MS = 6 * 60 * 60 * 1000;
const ANTI_RAFALE_ANOMALIE_MS = 60 * 60 * 1000;

// Echeances connues, sans lien avec une API : a tenir a jour a chaque rotation
// (journal des rotations). Le domaine est lu en direct (RDAP).
// [lot 6, P2-04 / P2-07] Une entree par cle (dates deduites le 20.09.2026, geste 0.6 :
// creation + 1 an, inscrites LA VEILLE faute de date a la seconde), le jeton GitHub de
// la vigie (inchange) et la carte bancaire du compte OVHcloud (un impaye suspendrait
// les deux bases).
const ECHEANCES_FIXES = [
  { cle: "scaleway-test", nom: "Cle API Scaleway du test (envoi des e-mails)", date: "2027-08-22" },
  { cle: "scaleway-production", nom: "Cles API Scaleway du 16.09.2026 (production)", date: "2027-09-15" },
  { cle: "scaleway-vigie", nom: "Cle API Scaleway de la vigie (abonnements)", date: "2027-09-19" },
  { cle: "github", nom: "Jeton GitHub de la vigie", date: "2027-09-19" },
  { cle: "carte-ovh", nom: "Carte bancaire du compte OVHcloud", date: "2027-02-28" },
  // [lot 10, P2-03] jeton du deploiement par GitHub Actions (secret CLOUDFLARE_API_TOKEN)
  { cle: "cloudflare-deploiement", nom: "Jeton Cloudflare de deploiement de la vigie", date: "2027-10-04" },
  // [produit 1.639.0, 10.11.2026] cle de l'application IAM cursus-connect-tem-domaines (gestion des
  // domaines des centres, variable SCW_TEM_CLE des deux projets Vercel) ; expire le 09.11.2027
  { cle: "scaleway-domaines", nom: "Cle API Scaleway de gestion des domaines des centres (produit)", date: "2027-11-08" },
];
const DOMAINES = ["cursusconnect.com"];
const PREAVIS_JOURS = 30;

// Abonnement aux alertes d'incident (page d'etat publique). Double consentement :
// rien n'est envoye a une adresse qui n'a pas confirme. File d'envoi en base :
// ENVOIS_PAR_MINUTE courriels par passage (plafonds du plan gratuit de Workers :
// 50 requetes sortantes et 50 requetes D1 par invocation). Une rafale de
// changements d'etat est fusionnee : un abonne recoit au plus un courriel d'etat
// toutes les NOTIF_MIN_MS, portant l'etat le plus recent.
const ENVOIS_PAR_MINUTE = 15;
const NOTIF_MIN_MS = 10 * 60 * 1000;
const RELANCE_CONFIRMATION_MS = 10 * 60 * 1000;
const CONFIRMATIONS_PAR_JOUR = 200;
const ATTENTE_MAX_MS = 48 * 3600000;       // une inscription non confirmee s'efface
const ESSAIS_MAX = 5;
const FORME_EMAIL = /^[^\s@<>"',;]{1,64}@[^\s@<>"',;]{1,190}\.[a-z]{2,}$/i;
const PAGE_ETAT = "https://status.cursusconnect.com";
const REPONSE_SUPPORT = "support@lifesupportdistribution.fr";

export default {
  async scheduled(controller, env, ctx) {
    const t = new Date(controller.scheduledTime || Date.now());
    const minute = t.getUTCMinutes(), heure = t.getUTCHours();
    const erreurs = [];
    const tache = async (nom, f) => { try { await f(); } catch (e) { console.error(`${nom} : ${e.message}`); erreurs.push(`${nom} : ${e.message}`); } };

    await tache("schema", () => preparer(env));
    await tache("alertes differees", () => rejouerAlertes(env)); // [lot 6, P3-02]
    await tache("sonde production", () => surveiller(env, "production", env.SONDE_PRODUCTION_URL, t));
    if (env.SONDE_TEST_URL && minute % 5 === 0) await tache("sonde test", () => surveiller(env, "test", env.SONDE_TEST_URL, t));
    if (MINUTES_DECLENCHEMENT.includes(minute)) await tache("declenchement GitHub", () => declencherReleve(env));
    if (minute === MINUTE_TACHES) await tache("taches planifiees", () => verifierTaches(env, t));
    await tache("envois", () => traiterEnvois(env, t));
    if (heure === MINUTE_EPREUVE.h && minute === MINUTE_EPREUVE.m) {
      await tache("epreuve production", () => epreuver(env, "production", env.SONDE_PRODUCTION_URL, t, "quotidienne"));
      if (env.SONDE_TEST_URL) await tache("epreuve test", () => epreuver(env, "test", env.SONDE_TEST_URL, t, "quotidienne"));
    }
    if (heure === MINUTE_PREUVE_DE_VIE.h && minute === MINUTE_PREUVE_DE_VIE.m) {
      await tache("echeances", () => verifierEcheances(env, t));
      await tache("preuve de vie", () => preuveDeVie(env, t));
      await tache("menage", () => menage(env, t));
    }
    if (heure === MINUTE_CONFORMITE.h && minute === MINUTE_CONFORMITE.m) {
      await tache("controle de conformite", () => declencherWorkflow(env, WORKFLOW_CONFORMITE));
    }
    if (minute === MINUTE_PARCOURS) await tache("parcours", () => jouerParcours(env, t));

    if (erreurs.length) throw new Error(erreurs.join(" | ")); // marque l'invocation en echec dans les journaux
  },

  async fetch(requete, env) {
    const url = new URL(requete.url);
    try {
      if (url.pathname === "/signal" && requete.method === "POST") return await recevoirSignal(requete, env, new Date());
      if (url.pathname.startsWith("/abonnement")) return await abonnement(requete, env, new Date());
      if (url.pathname === "/tableau" && requete.method === "GET") return await tableau(requete, env, new Date());
    } catch (e) {
      console.error(`fetch ${url.pathname} : ${e.message}`);
      return new Response("", { status: 500 });
    }
    return new Response("", { status: 404 });
  },
};

/* --- schema D1 (cree a la premiere invocation, sans migration a jouer) ------ */
let _prepare = false;
async function preparer(env) {
  if (_prepare) return;
  await env.ETAT.batch([
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS etat (env TEXT PRIMARY KEY, verdict TEXT, depuis TEXT,
      en_attente TEXT, compte INTEGER, derniere_alerte TEXT, detail TEXT, maj TEXT)`),
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS transitions (id INTEGER PRIMARY KEY AUTOINCREMENT,
      env TEXT, de TEXT, vers TEXT, t TEXT, detail TEXT)`),
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS mesures (env TEXT, heure TEXT, n INTEGER, ko INTEGER,
      ms_total INTEGER, ms_max INTEGER, PRIMARY KEY (env, heure))`),
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS signaux (cle TEXT PRIMARY KEY, env TEXT, type TEXT, nom TEXT,
      ok INTEGER, detail TEXT, t TEXT, derniere_alerte TEXT, compte INTEGER)`),
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS echeances (cle TEXT PRIMARY KEY, nom TEXT, date TEXT,
      source TEXT, verifie TEXT, derniere_alerte TEXT)`),
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS abonnes (email TEXT PRIMARY KEY, jeton TEXT UNIQUE, etat TEXT,
      cree TEXT, confirme TEXT, derniere_demande TEXT)`),
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS envois (id INTEGER PRIMARY KEY AUTOINCREMENT, genre TEXT,
      email TEXT, jeton TEXT, sujet TEXT, texte TEXT, html TEXT, apres TEXT, essais INTEGER DEFAULT 0,
      statut TEXT DEFAULT 'a_envoyer', erreur TEXT)`),
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS compteurs (cle TEXT PRIMARY KEY, n INTEGER, valeur TEXT)`),
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS epreuves (env TEXT PRIMARY KEY, t TEXT, ok INTEGER, reussies INTEGER,
      total INTEGER, version TEXT, motif TEXT, detail TEXT, derniere_alerte TEXT)`),
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS versions (env TEXT PRIMARY KEY, version TEXT, t TEXT)`),
    // [module 2, E-1 a E-4] les parcours d'un utilisateur : l'etat de chacun, et 7 jours de passages
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS parcours (nom TEXT PRIMARY KEY, t TEXT, ok INTEGER, ms INTEGER,
      etape TEXT, detail TEXT, echecs INTEGER DEFAULT 0, alerte TEXT)`),
    env.ETAT.prepare(`CREATE TABLE IF NOT EXISTS parcours_journal (id INTEGER PRIMARY KEY AUTOINCREMENT, nom TEXT, t TEXT,
      ok INTEGER, ms INTEGER, etape TEXT)`),
  ]);
  // [module 2, S-2] la langue de l'abonne (et de chaque envoi) : colonnes ajoutees aux tables
  // existantes ; une ligne anterieure (NULL) est en francais.
  for (const table of ["abonnes", "envois"]) {
    const { results } = await env.ETAT.prepare(`PRAGMA table_info(${table})`).all();
    if (!(results || []).some((c) => c.name === "langue")) await env.ETAT.prepare(`ALTER TABLE ${table} ADD COLUMN langue TEXT`).run();
  }
  _prepare = true;
}

/* --- 1. sonder ------------------------------------------------------------- */
export async function sonder(url) {
  const debut = Date.now();
  const ctrl = new AbortController(); const minuteur = setTimeout(() => ctrl.abort(), DELAI_SONDE_MS);
  let r, corps;
  try {
    r = await fetch(url, { signal: ctrl.signal, headers: { "Cache-Control": "no-store", "User-Agent": "cursus-connect-vigie" } });
    corps = await r.json();
  } catch (e) {
    clearTimeout(minuteur);
    return { verdict: "injoignable", http: r ? r.status : null, ms: Date.now() - debut, version: null,
             detail: r ? `reponse illisible (HTTP ${r.status})` : (e.name === "AbortError" ? "aucune reponse en 10 s" : "erreur reseau") };
  }
  clearTimeout(minuteur);
  const ms = Date.now() - debut;
  const base = { http: r.status, ms, version: corps.version || null };
  if (r.status === 200 && corps.etat === "ok") return { ...base, verdict: "ok", detail: "" };
  if (corps.etat === "degrade") return { ...base, verdict: "degrade", detail: cause(corps) };
  if (r.status === 503 || corps.etat === "hors service") return { ...base, verdict: "hors_service", detail: cause(corps) };
  return { ...base, verdict: "injoignable", detail: `reponse inattendue (HTTP ${r.status}, etat ${corps.etat || "absent"})` };
}

// Ce qui a casse, d'apres le bulletin public (qui ne contient ni hote ni identifiant).
function cause(c) {
  const l = [];
  if (c.base && c.base !== "ok") l.push(`base ${c.base}`);
  if (c.schema != null && c.schemaRequis != null && c.schema < c.schemaRequis) l.push(`schema ${c.schema}/${c.schemaRequis}`);
  if (c.stockage && c.stockage !== "ok") l.push(`stockage ${c.stockage}`);
  if (c.cloisonnement && c.cloisonnement !== "actif") l.push(`cloisonnement ${c.cloisonnement}`);
  if (c.courriel && c.courriel !== "ok") l.push(`courriel ${c.courriel}`); // [1.575.0]
  if (c.tls && c.tls !== "ca_fournie") l.push(`tls ${c.tls}`);
  return l.join(", ") || "cause non precisee par le bulletin";
}

/* --- 2. suivre l'etat et alerter aux transitions ---------------------------- */
async function surveiller(env, nom, url, t) {
  const releve = await sonder(url);
  await mesurer(env, nom, t, releve);
  await suivreVersion(env, nom, url, t, releve);
  const etat = await lireEtat(env, nom);
  const maintenant = t.toISOString();

  if (releve.verdict === etat.verdict) {
    // Rien de neuf. Rappel horaire si la production reste en panne.
    if (etat.en_attente) await ecrireEtat(env, nom, { ...etat, en_attente: null, compte: 0, maj: maintenant });
    if (nom === "production" && etat.verdict !== "ok" && t.getTime() - Date.parse(etat.derniere_alerte || 0) >= RAPPEL_MS) {
      await pushover(env, `Cursus Connect - ${nom}`,
        `Toujours ${libelle(etat.verdict)} depuis ${heureLocale(etat.depuis)} (${duree(etat.depuis, maintenant)}). ${releve.detail}`.trim(), 1);
      await ecrireEtat(env, nom, { ...etat, derniere_alerte: maintenant, maj: maintenant });
    }
    return;
  }

  // Verdict different : on le confirme sur plusieurs releves d'affilee.
  const compte = etat.en_attente === releve.verdict ? etat.compte + 1 : 1;
  if (compte < CONFIRMATIONS) {
    console.log(`${nom} : ${releve.verdict} vu ${compte}/${CONFIRMATIONS} (${releve.detail || "-"})`);
    await ecrireEtat(env, nom, { ...etat, en_attente: releve.verdict, compte, maj: maintenant });
    return;
  }

  // Transition confirmee. [lot 6, P3-02] ENREGISTRER et PREVENIR LES ABONNES d'abord,
  // Pushover ensuite : une panne de Pushover ne bloque plus ni le journal des
  // transitions ni les courriels aux abonnes. L'alerte refusee est mise en attente
  // et rejouee chaque minute (rejouerAlertes) jusqu'a ce que Pushover l'accepte.
  const priorite = nom === "production" ? ({ ok: 0, degrade: 1 }[releve.verdict] ?? 2) : 0;
  const message = releve.verdict === "ok"
    ? `Retabli a ${heureLocale(maintenant)} apres ${duree(etat.depuis, maintenant)}. Version ${releve.version || "?"}, reponse en ${releve.ms} ms.`
    : `${libelle(releve.verdict).toUpperCase()} depuis ${heureLocale(maintenant)}. ${releve.detail}${releve.http ? ` (HTTP ${releve.http})` : ""}. ${CONFIRMATIONS} releves consecutifs.`;
  await ecrireEtat(env, nom, { verdict: releve.verdict, depuis: maintenant, en_attente: null, compte: 0,
                               derniere_alerte: maintenant, detail: releve.detail, maj: maintenant });
  await env.ETAT.prepare("INSERT INTO transitions (env, de, vers, t, detail) VALUES (?, ?, ?, ?, ?)")
    .bind(nom, etat.verdict, releve.verdict, maintenant, releve.detail || "").run();
  if (nom === "production") await notifierAbonnes(env, etat, releve, t);
  await alerterTransition(env, nom, `Cursus Connect - ${nom}`, message, priorite);
}

// Une ligne par heure et par environnement : nombre de releves, releves non ok,
// durees. Sept jours gardes : de quoi voir une lenteur s'installer.
async function mesurer(env, nom, t, releve) {
  const heure = t.toISOString().slice(0, 13) + ":00Z";
  const ko = releve.verdict === "ok" ? 0 : 1;
  await env.ETAT.prepare(`INSERT INTO mesures (env, heure, n, ko, ms_total, ms_max) VALUES (?, ?, 1, ?, ?, ?)
    ON CONFLICT(env, heure) DO UPDATE SET n = n + 1, ko = ko + excluded.ko,
    ms_total = ms_total + excluded.ms_total, ms_max = MAX(ms_max, excluded.ms_max)`)
    .bind(nom, heure, ko, releve.ms || 0, releve.ms || 0).run();
}

const libelle = (v) => ({ ok: "en service", degrade: "degrade", hors_service: "hors service", injoignable: "injoignable" }[v] || v);
const duree = (a, b) => { const m = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`; };
const heureLocale = (iso) => new Intl.DateTimeFormat("fr-FR", { timeZone: FUSEAU, hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
const dateLocale = (iso) => new Intl.DateTimeFormat("fr-FR", { timeZone: FUSEAU, day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(iso));

/* --- etat en D1 ------------------------------------------------------------- */
async function lireEtat(env, nom) {
  const l = await env.ETAT.prepare("SELECT * FROM etat WHERE env = ?").bind(nom).first();
  return l || { verdict: "ok", depuis: new Date().toISOString(), en_attente: null, compte: 0, derniere_alerte: null, detail: "", maj: null };
}
async function ecrireEtat(env, nom, e) {
  await env.ETAT.prepare(`INSERT INTO etat (env, verdict, depuis, en_attente, compte, derniere_alerte, detail, maj)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(env) DO UPDATE SET verdict = excluded.verdict, depuis = excluded.depuis,
    en_attente = excluded.en_attente, compte = excluded.compte, derniere_alerte = excluded.derniere_alerte,
    detail = excluded.detail, maj = excluded.maj`)
    .bind(nom, e.verdict, e.depuis, e.en_attente, e.compte, e.derniere_alerte, e.detail || "", e.maj).run();
}

/* --- nouvelle version : l'epreuve d'environnement tout de suite ------------------ */
// La premiere version vue n'est que memorisee. Ensuite, tout changement de version
// declenche l'epreuve dans la minute : une promotion dont un reglage ne repond pas
// se voit avant qu'un client ne s'en apercoive.
async function suivreVersion(env, nom, url, t, releve) {
  if (!releve.version) return;
  const v = await env.ETAT.prepare("SELECT version FROM versions WHERE env = ?").bind(nom).first();
  if (v && v.version === releve.version) return;
  await env.ETAT.prepare(`INSERT INTO versions (env, version, t) VALUES (?, ?, ?)
    ON CONFLICT(env) DO UPDATE SET version = excluded.version, t = excluded.t`).bind(nom, releve.version, t.toISOString()).run();
  if (!v) return;
  console.log(`${nom} : nouvelle version ${releve.version} (avant ${v.version}) -> epreuve`);
  await epreuver(env, nom, url, t, `nouvelle version ${releve.version}`);
}

/* --- l'epreuve d'environnement ------------------------------------------------------ */
// POST /api/epreuve du produit (lot 1.577.0), avec le jeton partage. Le produit exerce
// ses reglages et repond un verdict par reglage, sans hote ni identifiant. Alerte a
// chaque echec (haute en production, normale sur le test), une fois par jour au plus
// pour un meme echec ; retablissement annonce.
export async function epreuver(env, nom, urlSante, t, motif) {
  if (!env.VIGIE_SIGNAL_JETON || !urlSante) return null;
  const url = urlSante.replace(/\/api\/sante\/?$/, "/api/epreuve");
  const ctrl = new AbortController(); const minuteur = setTimeout(() => ctrl.abort(), DELAI_EPREUVE_MS);
  let r, corps;
  try {
    r = await fetch(url, { method: "POST", signal: ctrl.signal,
      headers: { "Authorization": `Bearer ${env.VIGIE_SIGNAL_JETON}`, "Content-Type": "application/json", "User-Agent": "cursus-connect-vigie" },
      body: JSON.stringify({ destinataire: env.EPREUVE_DESTINATAIRE || "" }) });
    corps = await r.json();
  } catch (e) {
    clearTimeout(minuteur);
    corps = { ok: false, reussies: 0, total: 0, version: null, epreuves: [{ nom: "epreuve", ok: false, detail: r ? `reponse illisible (HTTP ${r.status})` : (e.name === "AbortError" ? "aucune reponse en 60 s" : "erreur reseau") }] };
  }
  clearTimeout(minuteur);
  if (r && r.status === 404) corps = { ok: false, reussies: 0, total: 0, version: null, epreuves: [{ nom: "epreuve", ok: false, detail: "route absente : produit anterieur a 1.577.0 ou jeton non pose dans Vercel" }] };
  const echecs = (corps.epreuves || []).filter((x) => !x.ok);
  const avant = await env.ETAT.prepare("SELECT * FROM epreuves WHERE env = ?").bind(nom).first();
  const maintenant = t.toISOString();
  let derniere = avant ? avant.derniere_alerte : null;
  const priorite = nom === "production" ? 1 : 0;
  if (!corps.ok) {
    const memeEchec = avant && !avant.ok && derniere && t.getTime() - Date.parse(derniere) < 86400000
      && JSON.stringify(echecs.map((x) => x.nom)) === JSON.stringify(JSON.parse(avant.detail || "[]").filter((x) => !x.ok).map((x) => x.nom));
    if (!memeEchec) {
      await pushover(env, `Cursus Connect - ${nom}`,
        `EPREUVE D'ENVIRONNEMENT EN ECHEC (${motif}) : ${corps.reussies || 0}/${corps.total || "?"} reglages operants. En defaut : `
        + echecs.map((x) => `${x.nom} (${x.detail || "?"})`).join(" ; ").slice(0, 600), priorite);
      derniere = maintenant;
    }
  } else if (avant && !avant.ok) {
    await pushover(env, `Cursus Connect - ${nom}`, `Epreuve d'environnement de nouveau reussie (${motif}) : ${corps.reussies}/${corps.total} reglages operants, version ${corps.version || "?"}.`, 0);
    derniere = null;
  }
  await env.ETAT.prepare(`INSERT INTO epreuves (env, t, ok, reussies, total, version, motif, detail, derniere_alerte)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(env) DO UPDATE SET t = excluded.t, ok = excluded.ok, reussies = excluded.reussies,
    total = excluded.total, version = excluded.version, motif = excluded.motif, detail = excluded.detail, derniere_alerte = excluded.derniere_alerte`)
    .bind(nom, maintenant, corps.ok ? 1 : 0, corps.reussies || 0, corps.total || 0, corps.version || null, motif,
          JSON.stringify((corps.epreuves || []).map((x) => ({ nom: x.nom, ok: !!x.ok, ms: x.ms || 0, detail: String(x.detail || "").slice(0, 120) }))), derniere).run();
  console.log(`epreuve ${nom} (${motif}) : ${corps.ok ? "ok" : "ECHEC"} ${corps.reussies || 0}/${corps.total || 0}`);
  return corps;
}

/* --- [lot 6, P3-02] alerte de transition : differee si Pushover est en panne ------ */
// Une seule alerte en attente par environnement (la plus recente remplace l'ancienne :
// c'est l'etat present qui compte). L'echec est releve pour marquer l'invocation.
async function alerterTransition(env, nom, titre, message, priorite) {
  const cle = `alerte:${nom}`;
  try {
    await pushover(env, titre, message, priorite);
    await env.ETAT.prepare("DELETE FROM compteurs WHERE cle = ?").bind(cle).run();
  } catch (e) {
    await env.ETAT.prepare(`INSERT INTO compteurs (cle, n, valeur) VALUES (?, 1, ?)
      ON CONFLICT(cle) DO UPDATE SET n = compteurs.n + 1, valeur = excluded.valeur`)
      .bind(cle, JSON.stringify({ titre, message, priorite })).run();
    throw e;
  }
}
export async function rejouerAlertes(env) {
  const { results } = await env.ETAT.prepare("SELECT cle, valeur FROM compteurs WHERE cle LIKE 'alerte:%'").all();
  for (const a of results || []) {
    const { titre, message, priorite } = JSON.parse(a.valeur);
    await pushover(env, titre, `${message} (alerte differee : Pushover etait indisponible)`, priorite);
    await env.ETAT.prepare("DELETE FROM compteurs WHERE cle = ?").bind(a.cle).run();
  }
}

/* --- Pushover ---------------------------------------------------------------- */
async function pushover(env, titre, message, priorite) {
  const corps = new URLSearchParams({ token: env.PUSHOVER_JETON, user: env.PUSHOVER_UTILISATEUR, title: titre,
    message: message.slice(0, 1000), priority: String(priorite) });
  if (priorite === 2) { corps.set("retry", "60"); corps.set("expire", "3600"); }
  const r = await fetch("https://api.pushover.net/1/messages.json", { method: "POST", body: corps });
  const rep = await r.json().catch(() => ({}));
  if (!r.ok || rep.status !== 1) throw new Error(`Pushover refuse : HTTP ${r.status} ${JSON.stringify(rep.errors || rep).slice(0, 200)}`);
  console.log(`Pushover : "${titre}" priorite ${priorite} envoye`);
}

/* --- 3. GitHub ----------------------------------------------------------------- */
const declencherReleve = (env) => declencherWorkflow(env, WORKFLOW);
async function declencherWorkflow(env, fichier) {
  const r = await fetch(`https://api.github.com/repos/${DEPOT}/actions/workflows/${fichier}/dispatches`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.GITHUB_JETON}`, "Accept": "application/vnd.github+json",
               "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "cursus-connect-vigie", "Content-Type": "application/json" },
    body: JSON.stringify({ ref: BRANCHE }),
  });
  if (!r.ok) throw new Error(`dispatch refuse : HTTP ${r.status} - ${(await r.text()).slice(0, 300)}`);
  console.log(`dispatch ${fichier} accepte : HTTP ${r.status}`);
}

/* --- signaux du produit ---------------------------------------------------------- */
// Le produit se signale lui-meme : une tache planifiee qui se termine (ok ou non),
// une anomalie vue en usage reel (un courriel refuse...). Le jeton est partage avec
// Vercel ; comparaison a temps constant. Rien de ce qui arrive ici n'est cru sur
// parole au-dela de sa forme : environnement connu, nom court, detail tronque.
const FORME_NOM = /^[a-z0-9_-]{1,40}$/;
export async function recevoirSignal(requete, env, t) {
  const attendu = env.VIGIE_SIGNAL_JETON || "";
  if (!attendu) return new Response("", { status: 404 });
  const recu = (requete.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!egal(recu, attendu)) return new Response("", { status: 401 });
  let s; try { s = await requete.json(); } catch { return new Response("", { status: 400 }); }
  const envNom = s && s.env, type = s && s.type, nom = s && s.nom;
  if (!["production", "test"].includes(envNom) || !["tache", "anomalie"].includes(type) || !FORME_NOM.test(nom || "")
      || typeof s.ok !== "boolean") return new Response("", { status: 400 });
  const detail = String(s.detail || "").replace(/[\r\n]+/g, " ").slice(0, 300);
  await preparer(env);
  const cle = `${envNom}:${type}:${nom}`;
  const avant = await env.ETAT.prepare("SELECT * FROM signaux WHERE cle = ?").bind(cle).first();
  const maintenant = t.toISOString();
  let derniereAlerte = avant ? avant.derniere_alerte : null;
  let compte = avant ? avant.compte || 0 : 0;
  const priorite = envNom === "production" ? 1 : 0;
  const titre = `Cursus Connect - ${envNom}`;

  if (!s.ok) {
    compte = avant && !avant.ok ? compte + 1 : 1;
    // Premiere occurrence : alerte tout de suite. Ensuite, une par heure au plus.
    const silence = derniereAlerte && avant && !avant.ok && t.getTime() - Date.parse(derniereAlerte) < ANTI_RAFALE_ANOMALIE_MS;
    if (!silence) {
      const quoi = type === "tache" ? `La tache planifiee « ${nom} » a echoue` : `Anomalie « ${nom} »`;
      await pushover(env, titre, `${quoi} a ${heureLocale(maintenant)}${compte > 1 ? ` (${compte} fois depuis la premiere alerte)` : ""}. ${detail}`.trim(), priorite);
      derniereAlerte = maintenant;
    }
  } else if (avant && !avant.ok) {
    const quoi = type === "tache" ? `La tache planifiee « ${nom} » a de nouveau reussi` : `Anomalie « ${nom} » resolue`;
    await pushover(env, titre, `${quoi} a ${heureLocale(maintenant)}.`, 0);
    derniereAlerte = null; compte = 0;
  } else if (avant && avant.derniere_alerte && type === "tache") {
    // Une tache qui avait ete signalee en retard vient de repasser.
    await pushover(env, titre, `La tache planifiee « ${nom} » a repris a ${heureLocale(maintenant)}.`, 0);
    derniereAlerte = null;
  }
  await env.ETAT.prepare(`INSERT INTO signaux (cle, env, type, nom, ok, detail, t, derniere_alerte, compte)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(cle) DO UPDATE SET ok = excluded.ok, detail = excluded.detail,
    t = excluded.t, derniere_alerte = excluded.derniere_alerte, compte = excluded.compte`)
    .bind(cle, envNom, type, nom, s.ok ? 1 : 0, detail, maintenant, derniereAlerte, compte).run();
  return new Response(null, { status: 204 }); // 204 : corps nul exige (un corps vide "" leve une erreur)
}

function egal(a, b) {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let d = 0; for (let i = 0; i < ea.length; i++) d |= ea[i] ^ eb[i];
  return d === 0;
}

/* --- 4. taches planifiees : leur silence est une anomalie ------------------------- */
// On ne surveille une tache qu'apres son premier signe de vie : pas de fausse alerte
// le jour ou le produit apprend a se signaler.
async function verifierTaches(env, t) {
  const { results } = await env.ETAT.prepare("SELECT * FROM signaux WHERE type = 'tache'").all();
  for (const s of results || []) {
    const maxH = TACHES[s.nom]; if (!maxH) continue;
    const silenceMs = t.getTime() - Date.parse(s.t);
    if (silenceMs < maxH * 3600000) continue;
    if (s.derniere_alerte && t.getTime() - Date.parse(s.derniere_alerte) < RAPPEL_TACHE_MS) continue;
    await pushover(env, `Cursus Connect - ${s.env}`,
      `La tache planifiee « ${s.nom} » n'a pas tourne depuis ${duree(s.t, t.toISOString())} (attendu : moins de ${maxH} h).`,
      s.env === "production" ? 1 : 0);
    await env.ETAT.prepare("UPDATE signaux SET derniere_alerte = ? WHERE cle = ?").bind(t.toISOString(), s.cle).run();
  }
}

/* --- 5. echeances -------------------------------------------------------------------- */
async function echeanceDomaine(domaine) {
  const r = await fetch(`https://rdap.org/domain/${domaine}`, { headers: { Accept: "application/rdap+json" } });
  if (!r.ok) throw new Error(`RDAP ${domaine} : HTTP ${r.status}`);
  const d = await r.json();
  const e = (d.events || []).find((x) => x.eventAction === "expiration");
  if (!e) throw new Error(`RDAP ${domaine} : pas de date d'expiration`);
  return e.eventDate.slice(0, 10);
}
export async function verifierEcheances(env, t) {
  const liste = ECHEANCES_FIXES.map((e) => ({ ...e, source: "journal des rotations" }));
  // [lot 6] une echeance retiree du registre (ex. l'ancienne ligne unique "scaleway")
  // ne doit pas rester au tableau de bord : seules les cles fixes et les domaines restent.
  const gardees = ECHEANCES_FIXES.map((e) => e.cle).concat(DOMAINES.map((d) => `domaine:${d}`));
  await env.ETAT.prepare(`DELETE FROM echeances WHERE cle NOT IN (${gardees.map(() => "?").join(", ")})`).bind(...gardees).run();
  for (const d of DOMAINES) {
    try { liste.push({ cle: `domaine:${d}`, nom: `Nom de domaine ${d}`, date: await echeanceDomaine(d), source: "RDAP" }); }
    catch (e) {
      const connu = await env.ETAT.prepare("SELECT * FROM echeances WHERE cle = ?").bind(`domaine:${d}`).first();
      if (connu) liste.push({ ...connu, source: "RDAP (derniere lecture)" });
      console.error(e.message);
    }
  }
  for (const e of liste) {
    const jours = Math.floor((Date.parse(e.date + "T00:00:00Z") - t.getTime()) / 86400000);
    const connu = await env.ETAT.prepare("SELECT derniere_alerte FROM echeances WHERE cle = ?").bind(e.cle).first();
    let derniere = connu ? connu.derniere_alerte : null;
    if (jours <= PREAVIS_JOURS) {
      // Une fois par semaine au-dela de 7 jours, chaque jour ensuite.
      const periode = (jours <= 7 ? 1 : 7) * 86400000 - 3600000;
      if (!derniere || t.getTime() - Date.parse(derniere) >= periode) {
        await pushover(env, "Cursus Connect - echeance",
          jours < 0 ? `${e.nom} : ECHUE depuis ${-jours} jour(s) (${dateLocale(e.date)}).`
                    : `${e.nom} : expire dans ${jours} jour(s), le ${dateLocale(e.date)}. A renouveler.`, 1);
        derniere = t.toISOString();
      }
    } else derniere = null;
    await env.ETAT.prepare(`INSERT INTO echeances (cle, nom, date, source, verifie, derniere_alerte) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(cle) DO UPDATE SET nom = excluded.nom, date = excluded.date, source = excluded.source,
      verifie = excluded.verifie, derniere_alerte = excluded.derniere_alerte`)
      .bind(e.cle, e.nom, e.date, e.source, t.toISOString(), derniere).run();
  }
}

/* --- preuve de vie, menage ------------------------------------------------------------ */
async function preuveDeVie(env, t) {
  const prod = await lireEtat(env, "production");
  const lignes = [`Production : ${libelle(prod.verdict)} depuis ${duree(prod.depuis, t.toISOString())}.`];
  if (env.SONDE_TEST_URL) { const test = await lireEtat(env, "test"); lignes.push(`Test : ${libelle(test.verdict)} depuis ${duree(test.depuis, t.toISOString())}.`); }
  const { results: ep } = await env.ETAT.prepare("SELECT env, ok, reussies, total FROM epreuves ORDER BY env").all();
  for (const x of ep || []) lignes.push(`Epreuve ${x.env} : ${x.ok ? "ok" : "ECHEC"} ${x.reussies}/${x.total}.`);
  try {
    const h = await (await fetch(HISTORIQUE_URL, { headers: { "Cache-Control": "no-store" } })).json();
    const hier = new Date(t.getTime() - 86400000).toISOString().slice(0, 10);
    const j = h.composants && h.composants.application && h.composants.application.jours && h.composants.application.jours[hier];
    lignes.push(j ? `Hier, GitHub : ${j.n} releves, ${j.ko} au rouge.` : "Hier, GitHub : aucun releve trouve.");
  } catch (e) { lignes.push("Historique GitHub illisible."); }
  await pushover(env, "Cursus Connect - vigie", lignes.join(" "), -2);
}
async function menage(env, t) {
  const limite = new Date(t.getTime() - MESURES_JOURS * 86400000).toISOString().slice(0, 13) + ":00Z";
  await env.ETAT.prepare("DELETE FROM mesures WHERE heure < ?").bind(limite).run();
  await env.ETAT.prepare("DELETE FROM transitions WHERE id NOT IN (SELECT id FROM transitions ORDER BY id DESC LIMIT 200)").run();
  await env.ETAT.prepare("DELETE FROM parcours_journal WHERE t < ?").bind(new Date(t.getTime() - MESURES_JOURS * 86400000).toISOString()).run(); // [module 2]
  // RGPD : une inscription jamais confirmee ne se garde pas ; un envoi abandonne non plus.
  await env.ETAT.prepare("DELETE FROM abonnes WHERE etat = 'en_attente' AND cree < ?")
    .bind(new Date(t.getTime() - ATTENTE_MAX_MS).toISOString()).run();
  await env.ETAT.prepare("DELETE FROM envois WHERE statut = 'abandon' AND apres < ?")
    .bind(new Date(t.getTime() - 7 * 86400000).toISOString()).run();
}

/* --- 8. les parcours d'un utilisateur (module 2, E-1 a E-4) ----------------------------- */
// Le bulletin public dit ce que le service declare de lui-meme ; les parcours font ce que fait
// un utilisateur, par les memes routes que l'ecran. Deux comptes sonde de Trois-Lacs (centre de
// demonstration de la production), crees par le PO dans Personnel : « Sonde vigie » (Assistante
// administrative : lecture des formations, depot dans le magasin transitoire « envois ») et
// « Sonde portail » (etudiant). Rien ne reste : le fichier depose est retire (abandon de son
// auteur, sans droit de suppression), les sessions sont fermees.
export function configParcours(env) {
  const app = (env.SONDE_APP_URL || String(env.SONDE_PRODUCTION_URL || "").replace(/\/api\/sante\/?$/, "")).replace(/\/+$/, "");
  return { app, equipe: env.SONDE_EQUIPE_EMAIL && env.SONDE_EQUIPE_MDP ? { email: env.SONDE_EQUIPE_EMAIL, mdp: env.SONDE_EQUIPE_MDP } : null,
           portail: env.SONDE_PORTAIL_EMAIL && env.SONDE_PORTAIL_MDP ? { email: env.SONDE_PORTAIL_EMAIL, mdp: env.SONDE_PORTAIL_MDP } : null };
}

// Une requete de la sonde : origine de l'application (garde des mutations), cookie de session,
// delai borne. Rend { status, corps } (corps JSON si lisible) ou leve une erreur nommee.
async function appelSonde(app, chemin, { methode = "GET", corps, cookie, brut = false } = {}) {
  const ctrl = new AbortController(); const minuteur = setTimeout(() => ctrl.abort(), DELAI_PARCOURS_MS);
  try {
    const entetes = { "User-Agent": "cursus-connect-vigie", "Origin": app, "Cache-Control": "no-store" };
    if (cookie) entetes.Cookie = cookie;
    if (corps !== undefined) entetes["Content-Type"] = "application/json";
    const r = await fetch(chemin.startsWith("http") ? chemin : app + chemin,
      { method: methode, headers: entetes, body: corps === undefined ? undefined : JSON.stringify(corps), signal: ctrl.signal });
    if (brut) return { status: r.status, r };
    let json = null; try { json = await r.json(); } catch { json = null; }
    return { status: r.status, corps: json, r };
  } catch (e) {
    throw new Error(e.name === "AbortError" ? `aucune reponse en ${DELAI_PARCOURS_MS / 1000} s` : "erreur reseau");
  } finally { clearTimeout(minuteur); }
}
const cookieDe = (r) => {
  const liste = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [r.headers.get("set-cookie") || ""];
  const m = liste.map((c) => /cc_session=([^;]+)/.exec(c || "")).find(Boolean);
  return m ? `cc_session=${m[1]}` : null;
};
// Une etape : leve une erreur « etape : detail » au premier ecart.
const exiger = (etape, cond, detail) => { if (!cond) throw Object.assign(new Error(detail), { etape }); };
async function connecter(app, compte) {
  const r = await appelSonde(app, "/api/auth/login", { methode: "POST", corps: { email: compte.email, motDePasse: compte.mdp } });
  exiger("connexion", r.status === 200 && r.corps && r.corps.ok, `HTTP ${r.status}${r.corps && r.corps.erreur ? ` (${r.corps.erreur})` : ""}`);
  const cookie = cookieDe(r.r);
  exiger("connexion", !!cookie, "pas de cookie de session");
  return cookie;
}
const deconnecter = async (app, cookie) => { if (cookie) { try { await appelSonde(app, "/api/auth/logout", { methode: "POST", cookie }); } catch { /* sans consequence */ } } };

// Chaque parcours rend { ok, etape, detail } ; la duree est mesuree par l'appelant.
export async function parcoursEquipe(app, compte, t) {
  const res = {};
  let cookie = null;
  const mesurer = async (nom, f) => {
    const debut = Date.now();
    try { await f(); res[nom] = { ok: true, ms: Date.now() - debut, etape: "", detail: "" }; }
    catch (e) { res[nom] = { ok: false, ms: Date.now() - debut, etape: e.etape || nom, detail: String(e.message || e).slice(0, 160) }; }
    return res[nom].ok;
  };
  // connexion : se connecter, puis la session dit qui l'on est
  const connecte = await mesurer("connexion", async () => {
    cookie = await connecter(app, compte);
    const s = await appelSonde(app, "/api/auth/session", { cookie });
    exiger("session", s.status === 200 && s.corps && s.corps.ok && s.corps.data && s.corps.data.compte
      && String(s.corps.data.compte.email).toLowerCase() === compte.email.toLowerCase() && s.corps.data.centre, `HTTP ${s.status}`);
  });
  if (!connecte) {
    // Non joués, et dits comme tels : une connexion refusée donne UNE alerte (celle de la
    // connexion), pas trois ; lecture et fichier gardent leur compte d'échecs.
    for (const n of ["lecture", "fichier"]) res[n] = { nonJoue: true, ok: false, ms: 0, etape: "connexion", detail: "non joué : connexion en échec" };
    return res;
  }
  // lecture : les formations du centre (la base, sous le cloisonnement du centre)
  await mesurer("lecture", async () => {
    const l = await appelSonde(app, "/api/v1/collections/sessions-formation?limite=5", { cookie });
    exiger("lecture", l.status === 200 && l.corps && l.corps.ok && Array.isArray(l.corps.data && l.corps.data.lignes), `HTTP ${l.status}`);
    exiger("lecture", l.corps.data.lignes.length > 0, "aucune formation lue");
  });
  // fichier : declarer, deposer au stockage, relire, retirer
  await mesurer("fichier", async () => {
    const contenu = `sonde;vigie\n${t.toISOString()}\n`;
    const taille = new TextEncoder().encode(contenu).length;
    const d = await appelSonde(app, "/api/v1/fichiers", { methode: "POST", cookie, corps: { magasin: "envois", nom: "sonde-vigie.csv", mime: "text/csv", taille } });
    exiger("declaration", d.status === 200 && d.corps && d.corps.ok && d.corps.data && d.corps.data.urlEnvoi, `HTTP ${d.status}${d.corps && d.corps.erreur ? ` (${d.corps.erreur})` : ""}`);
    const id = d.corps.data.id;
    try {
      const ctrl = new AbortController(); const m1 = setTimeout(() => ctrl.abort(), DELAI_PARCOURS_MS);
      let put;
      try { put = await fetch(d.corps.data.urlEnvoi, { method: "PUT", headers: { "Content-Type": "text/csv" }, body: contenu, signal: ctrl.signal }); }
      catch (e) { throw Object.assign(new Error(e.name === "AbortError" ? "stockage : aucune reponse" : "stockage : erreur reseau"), { etape: "depot" }); }
      finally { clearTimeout(m1); }
      exiger("depot", put.ok, `stockage HTTP ${put.status}`);
      const g = await appelSonde(app, `/api/v1/fichiers/${encodeURIComponent(id)}`, { cookie });
      exiger("relecture", g.status === 200 && g.corps && g.corps.ok && g.corps.data && g.corps.data.url, `HTTP ${g.status}`);
      const ctrl2 = new AbortController(); const m2 = setTimeout(() => ctrl2.abort(), DELAI_PARCOURS_MS);
      let lu;
      try { lu = await fetch(g.corps.data.url, { signal: ctrl2.signal }); }
      catch (e) { throw Object.assign(new Error("stockage : lecture impossible"), { etape: "relecture" }); }
      finally { clearTimeout(m2); }
      exiger("relecture", lu.ok && (await lu.text()) === contenu, `stockage HTTP ${lu.status} ou contenu different`);
    } finally {
      // retirer, meme apres un echec : le fichier de la sonde ne reste pas
      const a = await appelSonde(app, "/api/v1/fichiers", { methode: "POST", cookie, corps: { abandon: id } }).catch(() => null);
      if (!(a && a.status === 200 && a.corps && a.corps.ok && a.corps.data && a.corps.data.abandonne)) {
        res._retrait = `retrait du fichier ${id} non confirme`;
      }
    }
    exiger("retrait", !res._retrait, res._retrait);
  });
  await deconnecter(app, cookie);
  delete res._retrait;
  return res;
}

export async function parcoursPortail(app, compte) {
  const debut = Date.now();
  let cookie = null;
  try {
    cookie = await connecter(app, compte);
    const d = await appelSonde(app, "/api/v1/portail/donnees", { cookie });
    exiger("portail", d.status === 200 && d.corps && d.corps.ok && d.corps.data && d.corps.data.personneId, `HTTP ${d.status}${d.corps && d.corps.erreur ? ` (${d.corps.erreur})` : ""}`);
    return { ok: true, ms: Date.now() - debut, etape: "", detail: "" };
  } catch (e) {
    return { ok: false, ms: Date.now() - debut, etape: e.etape || "portail", detail: String(e.message || e).slice(0, 160) };
  } finally { await deconnecter(app, cookie); }
}

export async function jouerParcours(env, t) {
  const cfg = configParcours(env);
  if (!cfg.app || (!cfg.equipe && !cfg.portail)) return null; // non configures : le tableau de bord le dit
  // La production en panne : la transition a deja alerte ; les parcours n'ajoutent pas de bruit.
  const prod = await lireEtat(env, "production");
  if (prod.verdict !== "ok") { console.log(`parcours non joues : production ${prod.verdict}`); return null; }
  const resultats = {};
  if (cfg.equipe) Object.assign(resultats, await parcoursEquipe(cfg.app, cfg.equipe, t));
  if (cfg.portail) resultats.portail = await parcoursPortail(cfg.app, cfg.portail);
  const maintenant = t.toISOString();
  for (const nom of PARCOURS) {
    const r = resultats[nom]; if (!r) continue;
    const avant = await env.ETAT.prepare("SELECT * FROM parcours WHERE nom = ?").bind(nom).first();
    if (r.nonJoue) {
      await env.ETAT.prepare(`INSERT INTO parcours (nom, t, ok, ms, etape, detail, echecs, alerte) VALUES (?, ?, NULL, 0, ?, ?, 0, NULL)
        ON CONFLICT(nom) DO UPDATE SET t = excluded.t, ok = NULL, ms = 0, etape = excluded.etape, detail = excluded.detail`)
        .bind(nom, maintenant, r.etape, r.detail).run();
      continue; // ni compté dans les 24 h, ni alerte
    }
    const echecs = r.ok ? 0 : (avant ? avant.echecs || 0 : 0) + 1;
    let alerte = avant ? avant.alerte : null;
    if (!r.ok && echecs === ECHECS_ALERTE) {
      await pushover(env, "Cursus Connect - parcours",
        `PARCOURS « ${nom} » EN ECHEC (${ECHECS_ALERTE} passages d'affilee) : etape ${r.etape} — ${r.detail}.`, 0);
      alerte = maintenant;
    } else if (r.ok && avant && avant.alerte) {
      await pushover(env, "Cursus Connect - parcours", `Parcours « ${nom} » de nouveau reussi a ${heureLocale(maintenant)} (${r.ms} ms).`, 0);
      alerte = null;
    }
    await env.ETAT.prepare(`INSERT INTO parcours (nom, t, ok, ms, etape, detail, echecs, alerte) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(nom) DO UPDATE SET t = excluded.t, ok = excluded.ok, ms = excluded.ms, etape = excluded.etape,
      detail = excluded.detail, echecs = excluded.echecs, alerte = excluded.alerte`)
      .bind(nom, maintenant, r.ok ? 1 : 0, r.ms || 0, r.etape || "", r.detail || "", echecs, alerte).run();
    await env.ETAT.prepare("INSERT INTO parcours_journal (nom, t, ok, ms, etape) VALUES (?, ?, ?, ?, ?)")
      .bind(nom, maintenant, r.ok ? 1 : 0, r.ms || 0, r.etape || "").run();
  }
  console.log(`parcours : ${PARCOURS.filter((n) => resultats[n]).map((n) => `${n} ${resultats[n].nonJoue ? "non joue" : resultats[n].ok ? "ok" : "ECHEC"}`).join(", ")}`);
  return resultats;
}

/* --- tableau de bord ------------------------------------------------------------------- */
// Il vit ICI et non dans le produit : le jour ou le produit tombe, c'est la que
// l'exploitant regarde. Authentification Basic (utilisateur « lsd »), mot de passe
// en secret du Worker, comparaison a temps constant ; sans mot de passe configure,
// la page n'existe pas.
export async function tableau(requete, env, t) {
  const mdp = env.VIGIE_TABLEAU_MDP || "";
  if (!mdp) return new Response("", { status: 404 });
  const auth = requete.headers.get("Authorization") || "";
  let ok = false;
  if (auth.startsWith("Basic ")) {
    try { ok = egal(atob(auth.slice(6)), `lsd:${mdp}`); } catch { ok = false; }
  }
  if (!ok) return new Response("Authentification requise", { status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Cursus Connect - vigie", charset="UTF-8"' } });
  await preparer(env);
  const q = async (sql, ...b) => (await env.ETAT.prepare(sql).bind(...b).all()).results || [];
  const etats = await q("SELECT * FROM etat ORDER BY env");
  const depuis24 = new Date(t.getTime() - 24 * 3600000).toISOString().slice(0, 13) + ":00Z";
  const mesures = await q("SELECT * FROM mesures WHERE heure >= ? ORDER BY env, heure", depuis24);
  const transitions = await q("SELECT * FROM transitions ORDER BY id DESC LIMIT 20");
  const signaux = await q("SELECT * FROM signaux ORDER BY env, type, nom");
  const echeances = await q("SELECT * FROM echeances ORDER BY date");
  const epreuves = await q("SELECT * FROM epreuves ORDER BY env");
  const parcours = await q("SELECT * FROM parcours");
  const parcours24 = await q("SELECT nom, COUNT(*) AS n, SUM(ok) AS reussis FROM parcours_journal WHERE t >= ? GROUP BY nom",
    new Date(t.getTime() - 24 * 3600000).toISOString());
  const abonnes = (await q("SELECT etat, COUNT(*) AS n FROM abonnes GROUP BY etat"))
    .reduce((a, x) => ({ ...a, [x.etat]: x.n }), {});
  const file = (await q("SELECT statut, COUNT(*) AS n FROM envois GROUP BY statut"))
    .reduce((a, x) => ({ ...a, [x.statut]: x.n }), {});
  const cfg = configParcours(env);
  return new Response(pageTableau({ t, etats, mesures, transitions, signaux, echeances, abonnes, file, epreuves, code: codeEnService(env),
    parcours, parcours24, parcoursConfig: { equipe: !!cfg.equipe, portail: !!cfg.portail } }), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
               "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" } });
}

/* [lot 10, P2-03] QUEL CODE TOURNE. La liaison de metadonnees de version
   (wrangler.toml, VERSION_CODE) donne l'identifiant de la version en service et son
   ETIQUETTE, posee par vigie-deployer.yml : empreinte de vigie.js et de wrangler.toml.
   Une version sans etiquette a ete faite ailleurs, dans l'editeur Cloudflare. */
export function codeEnService(env) {
  const v = env.VERSION_CODE;
  if (!v || !v.id) return { depot: false, texte: "métadonnées de version absentes : version antérieure au déploiement depuis le dépôt" };
  const quand = v.timestamp ? ` du ${dateHeure(v.timestamp)}` : "";
  if (!v.tag) return { depot: false, texte: `version ${String(v.id).slice(0, 8)}${quand} SANS étiquette : déployée hors du dépôt (éditeur Cloudflare ?)` };
  return { depot: true, texte: `étiquette ${v.tag} · version ${String(v.id).slice(0, 8)}${quand} · déployée depuis le dépôt` };
}

const echapper = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const COULEUR = { ok: "#1d7a46", degrade: "#b7791f", hors_service: "#b3261e", injoignable: "#b3261e" };
const dateHeure = (iso) => iso ? new Intl.DateTimeFormat("fr-FR", { timeZone: FUSEAU, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)) : "-";

/** @param {{ t: Date, etats: any[], mesures: any[], transitions: any[], signaux: any[], echeances: any[],
 *   abonnes?: Record<string, number>, file?: Record<string, number>, epreuves?: any[], code?: { depot: boolean, texte: string } }} p */
export function pageTableau({ t, etats, mesures, transitions, signaux, echeances, abonnes = {}, file = {}, epreuves = [], code = null,
  parcours = [], parcours24 = [], parcoursConfig = { equipe: false, portail: false } }) {
  const ETAPES_AFFICHEES = { declaration: "déclaration", depot: "dépôt", relecture: "relecture", retrait: "retrait", session: "session", lecture: "lecture", portail: "portail", connexion: "connexion" };
  const blocParcours = () => {
    const absents = [!parcoursConfig.equipe ? "compte « Sonde vigie » (SONDE_EQUIPE_EMAIL, SONDE_EQUIPE_MDP)" : null,
      !parcoursConfig.portail ? "compte « Sonde portail » (SONDE_PORTAIL_EMAIL, SONDE_PORTAIL_MDP)" : null].filter(Boolean);
    const ligne = (nom) => {
      const p = parcours.find((x) => x.nom === nom), j = parcours24.find((x) => x.nom === nom);
      if (!p) return `<tr><td>${nom}</td><td style="color:#646a80">pas encore joué</td><td>-</td><td>-</td><td>-</td><td>-</td></tr>`;
      const verdict = p.ok === null ? `<td style="color:#646a80">non joué</td>`
        : `<td style="color:${p.ok ? "#1d7a46" : "#b3261e"};font-weight:600">${p.ok ? "réussi" : `EN ÉCHEC${p.echecs > 1 ? ` (${p.echecs} d'affilée)` : ""}`}</td>`;
      return `<tr><td>${echapper(nom)}</td>${verdict}
        <td>${echapper(dateHeure(p.t))}</td><td>${p.ms} ms</td><td>${j ? `${j.reussis}/${j.n}` : "-"}</td><td>${p.ok ? "—" : p.ok === null ? echapper(p.detail) : `${echapper(ETAPES_AFFICHEES[p.etape] || p.etape)} — ${echapper(p.detail)}`}</td></tr>`;
    };
    return `<section class="bloc"><h2>Parcours d'un utilisateur — Trois-Lacs, chaque heure à la minute ${MINUTE_PARCOURS}</h2>
${absents.length ? `<p style="color:#b7791f">Non configuré : ${absents.map(echapper).join(" ; ")}. Ces parcours ne sont pas joués.</p>` : ""}
<table><tr><th>Parcours</th><th>Dernier verdict</th><th>Quand</th><th>Durée</th><th>24 h</th><th>En défaut</th></tr>${PARCOURS.map(ligne).join("")}</table></section>`;
  };
  const carte = (e) => {
    const m = mesures.filter((x) => x.env === e.env);
    const n = m.reduce((a, x) => a + x.n, 0), ko = m.reduce((a, x) => a + x.ko, 0);
    const moy = n ? Math.round(m.reduce((a, x) => a + x.ms_total, 0) / n) : 0;
    const max = m.reduce((a, x) => Math.max(a, x.ms_max), 0);
    const barres = m.map((x) => `<span title="${echapper(dateHeure(x.heure))} : ${x.n} relevés, ${x.ko} en défaut, ${Math.round(x.ms_total / x.n)} ms" style="background:${x.ko ? "#b3261e" : "#1d7a46"};opacity:${x.ko ? 1 : 0.35 + Math.min(0.65, x.ms_total / x.n / 3000)}"></span>`).join("");
    return `<section class="carte"><h2>${echapper(e.env)}</h2>
      <p class="verdict" style="color:${COULEUR[e.verdict] || "#444"}">${echapper(libelle(e.verdict))}</p>
      <p>depuis ${echapper(dateHeure(e.depuis))}${e.detail ? ` — ${echapper(e.detail)}` : ""}${e.en_attente ? ` · <b>${echapper(e.en_attente)} en confirmation</b>` : ""}</p>
      <p>24 h : ${n} relevés, ${ko} en défaut · réponse moyenne ${moy} ms, pire ${max} ms</p>
      <div class="barres">${barres}</div></section>`;
  };
  const ligneSignal = (s) => {
    const maxH = s.type === "tache" ? TACHES[s.nom] : null;
    const enRetard = maxH && t.getTime() - Date.parse(s.t) > maxH * 3600000;
    const etat = !s.ok ? "en échec" : enRetard ? "en retard" : "ok";
    return `<tr><td>${echapper(s.env)}</td><td>${echapper(s.type)}</td><td>${echapper(s.nom)}</td>
      <td style="color:${etat === "ok" ? "#1d7a46" : "#b3261e"}">${etat}</td><td>${echapper(dateHeure(s.t))}</td><td>${echapper(s.detail)}</td></tr>`;
  };
  const ligneEcheance = (e) => {
    const j = Math.floor((Date.parse(e.date + "T00:00:00Z") - t.getTime()) / 86400000);
    return `<tr><td>${echapper(e.nom)}</td><td>${echapper(dateLocale(e.date))}</td>
      <td style="color:${j <= PREAVIS_JOURS ? "#b3261e" : "#1d7a46"}">${j} j</td><td>${echapper(e.source)}</td></tr>`;
  };
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60"><title>Cursus Connect — vigie</title><style>
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;background:#f4f6fa;color:#1b1f2a}
header{background:#29327a;color:#fff;padding:14px 20px}header h1{margin:0;font-size:18px}header p{margin:4px 0 0;opacity:.8;font-size:13px}
main{padding:16px 20px;max-width:1100px}.cartes{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px}
.carte,.bloc{background:#fff;border-radius:10px;padding:14px 16px;box-shadow:0 1px 3px #0001;margin-bottom:14px}
h2{margin:0 0 6px;font-size:15px;color:#29327a}.carte h2{text-transform:capitalize}.verdict{font-size:22px;font-weight:700;margin:4px 0}
.barres{display:flex;gap:2px;height:28px;align-items:stretch}.barres span{flex:1;border-radius:2px}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{text-align:left;padding:5px 8px;border-bottom:1px solid #e6e9f0}
p{margin:4px 0;font-size:13px}</style></head><body>
<header><h1>Cursus Connect — vigie</h1><p>Mis à jour ${echapper(dateHeure(t.toISOString()))} · page rafraîchie chaque minute · historique public : status.cursusconnect.com</p></header>
<main><div class="cartes">${etats.map(carte).join("") || "<p>Aucun relevé encore.</p>"}</div>
<section class="bloc"><h2>Épreuve d'environnement — « ce qui est testé en test fonctionne en production »</h2>${epreuves.length ? `<table><tr><th>Env.</th><th>Verdict</th><th>Réglages</th><th>Version</th><th>Quand</th><th>Motif</th><th>En défaut</th></tr>${epreuves.map((e) => { let d = []; try { d = JSON.parse(e.detail || "[]"); } catch { d = []; } const ko = d.filter((x) => !x.ok); return `<tr><td>${echapper(e.env)}</td><td style="color:${e.ok ? "#1d7a46" : "#b3261e"};font-weight:600">${e.ok ? "opérant" : "EN ÉCHEC"}</td><td>${e.reussies}/${e.total}</td><td>${echapper(e.version || "-")}</td><td>${echapper(dateHeure(e.t))}</td><td>${echapper(e.motif)}</td><td>${ko.length ? ko.map((x) => `${echapper(x.nom)} — ${echapper(x.detail)}`).join("<br>") : "—"}</td></tr>`; }).join("")}</table>` : "<p>Aucune épreuve encore : première à 07:50 (Paris), ou dès la prochaine version.</p>"}</section>
${blocParcours()}
<section class="bloc"><h2>Tâches et signaux du produit</h2>${signaux.length ? `<table><tr><th>Env.</th><th>Type</th><th>Nom</th><th>État</th><th>Dernier signal</th><th>Détail</th></tr>${signaux.map(ligneSignal).join("")}</table>` : "<p>Aucun signal reçu du produit pour l'instant.</p>"}</section>
<section class="bloc"><h2>Abonnés aux alertes d'incident</h2><p>${abonnes.actif || 0} abonné(s) actif(s) · ${abonnes.en_attente || 0} en attente de confirmation · file d'envoi : ${file.a_envoyer || 0} à envoyer${file.abandon ? `, <b style="color:#b3261e">${file.abandon} abandonné(s)</b>` : ""}</p></section>
<section class="bloc"><h2>Code en service</h2><p style="color:${code && code.depot ? "#1d7a46" : "#b3261e"}">${echapper(code ? code.texte : "inconnu")}</p></section>
<section class="bloc"><h2>Échéances</h2>${echeances.length ? `<table><tr><th>Quoi</th><th>Date</th><th>Reste</th><th>Source</th></tr>${echeances.map(ligneEcheance).join("")}</table>` : "<p>Première vérification à 08:00 (Paris).</p>"}</section>
<section class="bloc"><h2>Dernières transitions</h2>${transitions.length ? `<table><tr><th>Quand</th><th>Env.</th><th>De</th><th>Vers</th><th>Détail</th></tr>${transitions.map((x) => `<tr><td>${echapper(dateHeure(x.t))}</td><td>${echapper(x.env)}</td><td>${echapper(libelle(x.de))}</td><td style="color:${COULEUR[x.vers] || "#444"}">${echapper(libelle(x.vers))}</td><td>${echapper(x.detail)}</td></tr>`).join("")}</table>` : "<p>Aucune transition journalisée.</p>"}</section>
</main></body></html>`;
}

/* --- abonnement aux alertes d'incident -------------------------------------------------- */
// Double consentement : l'inscription envoie un lien ; la confirmation se fait par un
// BOUTON (POST), car les antivirus de messagerie suivent les liens et confirmeraient a la
// place du destinataire. Meme regle pour la desinscription, qui accepte aussi le POST
// « en un clic » des messageries (RFC 8058). L'adresse desinscrite est EFFACEE.
// Donnees : l'adresse, deux dates, un jeton. Base D1 en juridiction UE.

function entetesCors(env) {
  return { "Access-Control-Allow-Origin": env.ABONNEMENT_ORIGINE || PAGE_ETAT,
           "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type",
           "Access-Control-Max-Age": "86400", "Vary": "Origin" };
}
const json = (corps, status, entetes = {}) => new Response(JSON.stringify(corps), { status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...entetes } });
function jetonAleatoire() {
  const o = new Uint8Array(24); crypto.getRandomValues(o);
  return [...o].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const baseVigie = (env, requete) => env.VIGIE_URL || (requete ? new URL(requete.url).origin : "");

export async function abonnement(requete, env, t) {
  const url = new URL(requete.url);
  const cors = entetesCors(env);
  if (url.pathname === "/abonnement" && requete.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  await preparer(env);
  if (url.pathname === "/abonnement" && requete.method === "POST") return inscrire(requete, env, t, cors);
  const jeton = (url.searchParams.get("j") || "").slice(0, 64);
  const l = langueAbo(url.searchParams.get("l")); // la langue du lien, pour un jeton inconnu
  if (url.pathname === "/abonnement/confirmer") return confirmer(requete, env, t, jeton, l);
  if (url.pathname === "/abonnement/desinscrire") return desinscrire(requete, env, t, jeton, l);
  return new Response("", { status: 404 });
}

async function inscrire(requete, env, t, cors) {
  if (!env.SCW_TEM_CLE || !env.SCW_PROJET || !env.ABONNEMENT_EXPEDITEUR) return json({ ok: false, err: "ferme" }, 503, cors);
  let corps; try { corps = await requete.json(); } catch { return json({ ok: false, err: "corps" }, 400, cors); }
  const email = String(corps && corps.email || "").trim().toLowerCase();
  if (!FORME_EMAIL.test(email) || email.length > 254) return json({ ok: false, err: "adresse" }, 400, cors);
  const langue = langueAbo(corps && corps.langue); // [module 2, S-2] la langue de la page d'etat
  const jour = t.toISOString().slice(0, 10);
  const c = await env.ETAT.prepare("SELECT n, valeur FROM compteurs WHERE cle = 'confirmations'").first();
  const n = c && c.valeur === jour ? c.n : 0;
  if (n >= CONFIRMATIONS_PAR_JOUR) return json({ ok: false, err: "plafond" }, 429, cors);
  const connu = await env.ETAT.prepare("SELECT * FROM abonnes WHERE email = ?").bind(email).first();
  // Reponse identique dans tous les cas : la page ne revele pas qui est abonne.
  const reponse = json({ ok: true }, 202, cors);
  if (connu && connu.etat === "actif") return reponse;
  if (connu && connu.derniere_demande && t.getTime() - Date.parse(connu.derniere_demande) < RELANCE_CONFIRMATION_MS) return reponse;
  const jeton = connu ? connu.jeton : jetonAleatoire();
  const maintenant = t.toISOString();
  await env.ETAT.prepare(`INSERT INTO abonnes (email, jeton, etat, cree, confirme, derniere_demande, langue)
    VALUES (?, ?, 'en_attente', ?, NULL, ?, ?) ON CONFLICT(email) DO UPDATE SET derniere_demande = excluded.derniere_demande,
    langue = excluded.langue`)
    .bind(email, jeton, maintenant, maintenant, langue).run();
  await env.ETAT.prepare(`INSERT INTO compteurs (cle, n, valeur) VALUES ('confirmations', ?, ?)
    ON CONFLICT(cle) DO UPDATE SET n = excluded.n, valeur = excluded.valeur`).bind(n + 1, jour).run();
  const lien = `${baseVigie(env, requete)}/abonnement/confirmer?j=${jeton}&l=${langue}`;
  const m = courrielConfirmation(lien, langue);
  await env.ETAT.prepare(`INSERT INTO envois (genre, email, jeton, sujet, texte, html, apres, langue) VALUES ('confirmation', ?, ?, ?, ?, ?, ?, ?)`)
    .bind(email, jeton, m.sujet, m.texte, m.html, maintenant, langue).run();
  // Premier essai tout de suite : l'utilisateur attend ce courriel. En cas d'echec,
  // la file le reprend a la minute suivante.
  await traiterEnvois(env, t, 1);
  return reponse;
}

// Une phrase du dictionnaire, l'adresse en gras (echappee).
const phraseAbo = (L, cle, email) => `<p>${remplirAbo(echapper(L[cle]), { email: `<b>${echapper(email)}</b>` })}</p>`;

async function confirmer(requete, env, t, jeton, lLien = "fr") {
  const a = jeton ? await env.ETAT.prepare("SELECT * FROM abonnes WHERE jeton = ?").bind(jeton).first() : null;
  const l = a ? langueAbo(a.langue) : lLien, L = ABO[l];
  if (!a) return pageHtml(L.invalideTitre, `<p>${echapper(L.invalide)}</p>`, 404, l);
  if (a.etat === "actif") return pageHtml(L.actifTitre, phraseAbo(L, "actif", a.email), 200, l);
  if (requete.method !== "POST") {
    return pageHtml(L.confirmerTitre, `${phraseAbo(L, "confirmer", a.email)}
<form method="post"><button type="submit">${echapper(L.confirmerBouton)}</button></form>`, 200, l);
  }
  await env.ETAT.prepare("UPDATE abonnes SET etat = 'actif', confirme = ? WHERE jeton = ?").bind(t.toISOString(), jeton).run();
  return pageHtml(L.confirmeTitre, phraseAbo(L, "confirme", a.email), 200, l);
}

async function desinscrire(requete, env, t, jeton, lLien = "fr") {
  const a = jeton ? await env.ETAT.prepare("SELECT * FROM abonnes WHERE jeton = ?").bind(jeton).first() : null;
  const l = a ? langueAbo(a.langue) : lLien, L = ABO[l];
  if (requete.method === "POST") {
    if (a) {
      await env.ETAT.prepare("DELETE FROM abonnes WHERE jeton = ?").bind(jeton).run();
      await env.ETAT.prepare("DELETE FROM envois WHERE jeton = ? AND statut = 'a_envoyer'").bind(jeton).run();
    }
    return pageHtml(L.desinscritTitre, `<p>${echapper(L.desinscrit)}</p>`, 200, l);
  }
  if (!a) return pageHtml(L.dejaTitre, `<p>${echapper(L.deja)}</p>`, 200, l);
  return pageHtml(L.desinscrireTitre, `${phraseAbo(L, "desinscrire", a.email)}
<form method="post"><button type="submit">${echapper(L.desinscrireBouton)}</button></form>`, 200, l);
}

function pageHtml(titre, contenu, status = 200, langue = "fr") {
  const L = ABO[langueAbo(langue)];
  return new Response(`<!doctype html><html lang="${langueAbo(langue)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${echapper(titre)} — ${echapper(L.suffixeTitre)}</title><style>
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#f4f6fa;color:#1b1f2a;margin:0;padding:48px 16px}
main{max-width:520px;margin:0 auto;background:#fff;border-radius:12px;padding:28px 30px;box-shadow:0 1px 3px #0001}
h1{font-size:20px;color:#29327a;margin:0 0 12px}p{line-height:1.5}button{font:inherit;font-weight:600;color:#fff;background:#1a6e9e;
border:0;border-radius:8px;padding:10px 18px;cursor:pointer}a{color:#1a6e9e}</style></head><body><main>
<h1>${echapper(titre)}</h1>${contenu}<p><a href="${PAGE_ETAT}">${echapper(L.lienPage)}</a></p></main></body></html>`, {
    status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex",
      "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" } });
}

/* [module 2, decision PO S-2 du 20.10.2026] L'ABONNEMENT DANS LA LANGUE DE L'ABONNE : la langue de la
   page d'etat au moment de l'inscription est gardee avec l'adresse ; confirmation, courriels d'etat,
   pages de confirmation et de desinscription la suivent. Les abonnes anterieurs restent en francais. */
export const LANGUES_ABO = ["fr", "de", "en"];
const langueAbo = (l) => (LANGUES_ABO.includes(l) ? l : "fr");
const LOCALE_ABO = { fr: "fr-FR", de: "de-DE", en: "en-GB" };
const ABO = {
  fr: {
    entete: "Cursus Connect — état des services", expediteur: "Cursus Connect — état des services",
    lienPage: "État des services Cursus Connect", suffixeTitre: "Cursus Connect",
    confSujet: "Cursus Connect — confirmez votre abonnement aux alertes d'incident", confTitre: "Confirmez votre abonnement",
    confP1: "Vous avez demandé à être prévenu des incidents de Cursus Connect.",
    confP2: "Pour activer l'abonnement, ouvrez ce lien puis cliquez sur « Confirmer » : {lien}",
    confP3: "Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : sans confirmation, votre adresse sera effacée sous 48 heures.",
    confPied: "Life Support Distribution · éditeur de Cursus Connect · {page}",
    invalideTitre: "Lien invalide ou expiré", invalide: "Ce lien de confirmation n'est plus valable : une inscription non confirmée s'efface au bout de 48 heures. Vous pouvez vous inscrire de nouveau depuis la page d'état.",
    actifTitre: "Abonnement actif", actif: "L'adresse {email} est déjà abonnée aux alertes d'incident de Cursus Connect.",
    confirmerTitre: "Confirmer l'abonnement", confirmer: "Recevoir un courriel à chaque incident de Cursus Connect, et à son rétablissement, à l'adresse {email} ?", confirmerBouton: "Confirmer l'abonnement",
    confirmeTitre: "Abonnement confirmé", confirme: "C'est fait : {email} sera prévenue de chaque incident de Cursus Connect et de son rétablissement. Chaque courriel contient un lien de désinscription.",
    desinscritTitre: "Désinscription faite", desinscrit: "Vous ne recevrez plus les alertes d'incident de Cursus Connect. Votre adresse a été effacée.",
    dejaTitre: "Déjà désinscrit", deja: "Cette adresse ne reçoit pas, ou plus, les alertes d'incident de Cursus Connect.",
    desinscrireTitre: "Se désinscrire", desinscrire: "Ne plus recevoir les alertes d'incident de Cursus Connect à l'adresse {email} ?", desinscrireBouton: "Me désinscrire",
    retabliSujet: "Cursus Connect — service rétabli", retabliTitre: "Le service est rétabli",
    retabli: "Cursus Connect fonctionne de nouveau normalement depuis {heure} (heure de Paris), après {duree} de perturbation.", merci: "Merci de votre patience.",
    degradeSujet: "Cursus Connect — service dégradé", degradeTitre: "Service dégradé",
    degrade: "Depuis {heure} (heure de Paris), Cursus Connect reste accessible, mais {quoi}.",
    degradeUn: "{touche} est perturbé", degradePlusieurs: "{touches} sont perturbés", degradeInconnu: "une de ses fonctions est perturbée", et: " et ",
    prevenus: "Nos équipes en ont été prévenues automatiquement et interviennent.",
    incidentSujet: "Cursus Connect — incident en cours", incidentTitre: "Incident en cours",
    incident: "Depuis {heure} (heure de Paris), Cursus Connect ne répond pas normalement.",
    incidentSuite: "Nos équipes en ont été prévenues automatiquement et interviennent. Vous recevrez un courriel au rétablissement.",
    suivi: "Suivi en direct : {page}",
    piedEtat: "Vous recevez ce message parce que vous êtes abonné aux alertes d'incident de Cursus Connect. {lien}.", seDesinscrire: "Se désinscrire",
    touche: { stockage: "le dépôt et la consultation des fichiers", courriel: "l'envoi des e-mails (convocations, invitations, codes de connexion)" },
    duree: (h, m) => (h ? `${h} h ${String(m).padStart(2, "0")}` : `${m} min`),
  },
  de: {
    entete: "Cursus Connect — Dienststatus", expediteur: "Cursus Connect — Dienststatus",
    lienPage: "Dienststatus von Cursus Connect", suffixeTitre: "Cursus Connect",
    confSujet: "Cursus Connect — bestätigen Sie Ihr Abonnement für Störungsmeldungen", confTitre: "Bestätigen Sie Ihr Abonnement",
    confP1: "Sie haben darum gebeten, über Störungen von Cursus Connect benachrichtigt zu werden.",
    confP2: "Um das Abonnement zu aktivieren, öffnen Sie diesen Link und klicken Sie auf „Abonnement bestätigen“: {lien}",
    confP3: "Wenn Sie diese Anfrage nicht gestellt haben, ignorieren Sie diese Nachricht: Ohne Bestätigung wird Ihre Adresse innerhalb von 48 Stunden gelöscht.",
    confPied: "Life Support Distribution · Herausgeber von Cursus Connect · {page}",
    invalideTitre: "Ungültiger oder abgelaufener Link", invalide: "Dieser Bestätigungslink ist nicht mehr gültig: Eine nicht bestätigte Anmeldung wird nach 48 Stunden gelöscht. Sie können sich auf der Statusseite erneut anmelden.",
    actifTitre: "Abonnement aktiv", actif: "Die Adresse {email} ist bereits für die Störungsmeldungen von Cursus Connect angemeldet.",
    confirmerTitre: "Abonnement bestätigen", confirmer: "Bei jeder Störung von Cursus Connect und bei ihrer Behebung eine E-Mail an {email} erhalten?", confirmerBouton: "Abonnement bestätigen",
    confirmeTitre: "Abonnement bestätigt", confirme: "Erledigt: {email} wird über jede Störung von Cursus Connect und ihre Behebung benachrichtigt. Jede E-Mail enthält einen Link zur Abmeldung.",
    desinscritTitre: "Abmeldung erfolgt", desinscrit: "Sie erhalten keine Störungsmeldungen von Cursus Connect mehr. Ihre Adresse wurde gelöscht.",
    dejaTitre: "Bereits abgemeldet", deja: "Diese Adresse ist nicht (mehr) für die Störungsmeldungen von Cursus Connect angemeldet.",
    desinscrireTitre: "Abmelden", desinscrire: "Keine Störungsmeldungen von Cursus Connect mehr an {email} erhalten?", desinscrireBouton: "Abmelden",
    retabliSujet: "Cursus Connect — Dienst wiederhergestellt", retabliTitre: "Der Dienst ist wiederhergestellt",
    retabli: "Cursus Connect funktioniert seit {heure} (mitteleuropäische Zeit) wieder normal, nach {duree} Störung.", merci: "Vielen Dank für Ihre Geduld.",
    degradeSujet: "Cursus Connect — Dienst eingeschränkt", degradeTitre: "Dienst eingeschränkt",
    degrade: "Seit {heure} (mitteleuropäische Zeit) ist Cursus Connect zwar erreichbar, aber {quoi}.",
    degradeUn: "{touche} ist gestört", degradePlusieurs: "{touches} sind gestört", degradeInconnu: "eine seiner Funktionen ist gestört", et: " und ",
    prevenus: "Unsere Teams wurden automatisch benachrichtigt und greifen ein.",
    incidentSujet: "Cursus Connect — laufende Störung", incidentTitre: "Laufende Störung",
    incident: "Seit {heure} (mitteleuropäische Zeit) antwortet Cursus Connect nicht normal.",
    incidentSuite: "Unsere Teams wurden automatisch benachrichtigt und greifen ein. Sie erhalten eine E-Mail, sobald der Dienst wiederhergestellt ist.",
    suivi: "Live-Verfolgung: {page}",
    piedEtat: "Sie erhalten diese Nachricht, weil Sie die Störungsmeldungen von Cursus Connect abonniert haben. {lien}.", seDesinscrire: "Abmelden",
    touche: { stockage: "das Hochladen und Öffnen von Dateien", courriel: "der E-Mail-Versand (Einladungen, Aufgebote, Anmeldecodes)" },
    duree: (h, m) => (h ? `${h} Std. ${String(m).padStart(2, "0")} Min.` : `${m} Min.`),
  },
  en: {
    entete: "Cursus Connect — service status", expediteur: "Cursus Connect — service status",
    lienPage: "Cursus Connect service status", suffixeTitre: "Cursus Connect",
    confSujet: "Cursus Connect — confirm your subscription to incident alerts", confTitre: "Confirm your subscription",
    confP1: "You asked to be notified of Cursus Connect incidents.",
    confP2: "To activate the subscription, open this link and click “Confirm the subscription”: {lien}",
    confP3: "If you did not make this request, ignore this message: without confirmation, your address will be deleted within 48 hours.",
    confPied: "Life Support Distribution · publisher of Cursus Connect · {page}",
    invalideTitre: "Invalid or expired link", invalide: "This confirmation link is no longer valid: an unconfirmed subscription is deleted after 48 hours. You can subscribe again from the status page.",
    actifTitre: "Subscription active", actif: "The address {email} is already subscribed to Cursus Connect incident alerts.",
    confirmerTitre: "Confirm the subscription", confirmer: "Receive an e-mail at {email} for every Cursus Connect incident, and when it is resolved?", confirmerBouton: "Confirm the subscription",
    confirmeTitre: "Subscription confirmed", confirme: "Done: {email} will be notified of every Cursus Connect incident and its resolution. Every e-mail contains an unsubscribe link.",
    desinscritTitre: "Unsubscribed", desinscrit: "You will no longer receive Cursus Connect incident alerts. Your address has been deleted.",
    dejaTitre: "Already unsubscribed", deja: "This address is not (or no longer) subscribed to Cursus Connect incident alerts.",
    desinscrireTitre: "Unsubscribe", desinscrire: "Stop receiving Cursus Connect incident alerts at {email}?", desinscrireBouton: "Unsubscribe",
    retabliSujet: "Cursus Connect — service restored", retabliTitre: "Service restored",
    retabli: "Cursus Connect has been working normally again since {heure} (Central European time), after {duree} of disruption.", merci: "Thank you for your patience.",
    degradeSujet: "Cursus Connect — degraded service", degradeTitre: "Degraded service",
    degrade: "Cursus Connect is available, but since {heure} (Central European time) {quoi}.",
    degradeUn: "{touche} is disrupted", degradePlusieurs: "{touches} are disrupted", degradeInconnu: "one of its functions is disrupted", et: " and ",
    prevenus: "Our teams have been alerted automatically and are working on it.",
    incidentSujet: "Cursus Connect — ongoing incident", incidentTitre: "Ongoing incident",
    incident: "Cursus Connect has not been responding normally since {heure} (Central European time).",
    incidentSuite: "Our teams have been alerted automatically and are working on it. You will receive an e-mail when the service is restored.",
    suivi: "Live updates: {page}",
    piedEtat: "You are receiving this message because you subscribed to Cursus Connect incident alerts. {lien}.", seDesinscrire: "Unsubscribe",
    touche: { stockage: "uploading and opening files", courriel: "e-mail delivery (invitations, joining instructions, sign-in codes)" },
    duree: (h, m) => (h ? `${h} h ${String(m).padStart(2, "0")} min` : `${m} min`),
  },
};
const remplirAbo = (modele, v = {}) => String(modele).replace(/\{(\w+)\}/g, (m, k) => (v[k] != null ? String(v[k]) : m));
const heureAbo = (iso, l) => new Intl.DateTimeFormat(LOCALE_ABO[langueAbo(l)], { timeZone: FUSEAU, hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
const dureeAbo = (a, b, l) => { const m = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60000)); return ABO[langueAbo(l)].duree(Math.floor(m / 60), m < 60 ? m : m % 60); };

// Courriels : texte ET HTML, sans image ni suivi.
function gabarit(titre, paragraphes, pied, langue = "fr") {
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#1b1f2a">
<div style="background:#29327a;color:#fff;padding:14px 20px;border-radius:10px 10px 0 0;font-weight:bold">${echapper(ABO[langueAbo(langue)].entete)}</div>
<div style="border:1px solid #e2e7f0;border-top:0;border-radius:0 0 10px 10px;padding:18px 20px">
<h2 style="font-size:17px;color:#29327a;margin:0 0 10px">${echapper(titre)}</h2>
${paragraphes.map((p) => `<p style="line-height:1.5;margin:0 0 10px">${p}</p>`).join("")}
<p style="font-size:12px;color:#646a80;margin-top:18px">${pied}</p></div></div>`;
  return html;
}
const sansBalises = (s) => s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

export function courrielConfirmation(lien, langue = "fr") {
  const L = ABO[langueAbo(langue)];
  const titre = L.confTitre;
  const p = [
    echapper(L.confP1),
    remplirAbo(echapper(L.confP2), { lien: `<a href="${echapper(lien)}">${echapper(lien)}</a>` }),
    echapper(L.confP3),
  ];
  const pied = remplirAbo(echapper(L.confPied), { page: `<a href="${PAGE_ETAT}">${PAGE_ETAT}</a>` });
  return { sujet: L.confSujet,
           texte: [titre, "", ...p.map(sansBalises), "", lien].join("\n"), html: gabarit(titre, p, pied, langue) };
}

// Ce que dit un courriel d'etat : l'etat, depuis quand, ce qui est touche - en mots de
// client, jamais un nom de composant interne ni un code d'erreur. [module 2] Dans la langue de l'abonne.
export function courrielEtat(etatAvant, releve, t, langue = "fr") {
  const L = ABO[langueAbo(langue)];
  const heure = heureAbo(t.toISOString(), langue);
  const touches = Object.entries(L.touche).filter(([k]) => (releve.detail || "").includes(k)).map(([, v]) => v);
  let sujet, titre, p;
  if (releve.verdict === "ok") {
    sujet = L.retabliSujet;
    titre = L.retabliTitre;
    p = [remplirAbo(L.retabli, { heure, duree: dureeAbo(etatAvant.depuis, t.toISOString(), langue) }), L.merci];
  } else if (releve.verdict === "degrade") {
    sujet = L.degradeSujet;
    titre = L.degradeTitre;
    const quoi = !touches.length ? L.degradeInconnu : touches.length === 1 ? remplirAbo(L.degradeUn, { touche: touches[0] })
      : remplirAbo(L.degradePlusieurs, { touches: touches.join(L.et) });
    p = [remplirAbo(L.degrade, { heure, quoi }), L.prevenus];
  } else {
    sujet = L.incidentSujet;
    titre = L.incidentTitre;
    p = [remplirAbo(L.incident, { heure }), L.incidentSuite];
  }
  p = p.map(echapper);
  p.push(remplirAbo(echapper(L.suivi), { page: `<a href="${PAGE_ETAT}">${PAGE_ETAT}</a>` }));
  return { sujet, titre, p };
}

// Une transition de production confirmee : un courriel par abonne actif. Une rafale est
// fusionnee : les courriels d'etat pas encore partis sont remplaces par le plus recent,
// et aucun ne part moins de NOTIF_MIN_MS apres le dernier courriel d'etat REELLEMENT
// parti (« derniere_notif », ecrit par la file, pas a la mise en file : sinon chaque
// remplacement repousserait l'envoi d'autant).
async function notifierAbonnes(env, etatAvant, releve, t) {
  if (!env.SCW_TEM_CLE) return;
  const { results } = await env.ETAT.prepare("SELECT email, jeton, langue FROM abonnes WHERE etat = 'actif'").all();
  if (!results || !results.length) return;
  await env.ETAT.prepare("DELETE FROM envois WHERE genre = 'etat' AND statut = 'a_envoyer'").run();
  const dernier = await env.ETAT.prepare("SELECT valeur FROM compteurs WHERE cle = 'derniere_notif'").first();
  const apres = new Date(Math.max(t.getTime(), dernier ? Date.parse(dernier.valeur) + NOTIF_MIN_MS : 0)).toISOString();
  const messages = {}; // un message par langue (S-2)
  const base = baseVigie(env);
  const stmts = results.map((a) => {
    const l = langueAbo(a.langue);
    const m = messages[l] || (messages[l] = courrielEtat(etatAvant, releve, t, l));
    const L = ABO[l];
    const lienD = `${base}/abonnement/desinscrire?j=${a.jeton}&l=${l}`;
    const pied = remplirAbo(echapper(L.piedEtat), { lien: `<a href="${lienD}">${echapper(L.seDesinscrire)}</a>` });
    const html = gabarit(m.titre, m.p, pied, l);
    const texte = [m.titre, "", ...m.p.map(sansBalises), "", `${L.seDesinscrire}${l === "fr" ? " :" : ":"} ${lienD}`].join("\n"); // « : » à la française en FR seulement
    return env.ETAT.prepare(`INSERT INTO envois (genre, email, jeton, sujet, texte, html, apres, langue) VALUES ('etat', ?, ?, ?, ?, ?, ?, ?)`)
      .bind(a.email, a.jeton, m.sujet, texte, html, apres, l);
  });
  await env.ETAT.batch(stmts);
}

// La file : au plus `max` courriels par passage, reessai espace, abandon signale.
export async function traiterEnvois(env, t, max = ENVOIS_PAR_MINUTE) {
  if (!env.SCW_TEM_CLE || !env.SCW_PROJET || !env.ABONNEMENT_EXPEDITEUR) return;
  const { results } = await env.ETAT.prepare(`SELECT * FROM envois WHERE statut = 'a_envoyer' AND apres <= ?
    ORDER BY genre = 'confirmation' DESC, id LIMIT ?`).bind(t.toISOString(), max).all();
  let etatParti = false;
  for (const e of results || []) {
    try {
      await envoyerTem(env, e);
      await env.ETAT.prepare("DELETE FROM envois WHERE id = ?").bind(e.id).run();
      if (e.genre === "etat") etatParti = true;
    } catch (err) {
      const essais = (e.essais || 0) + 1;
      const abandon = essais >= ESSAIS_MAX;
      await env.ETAT.prepare("UPDATE envois SET essais = ?, erreur = ?, statut = ?, apres = ? WHERE id = ?")
        .bind(essais, String(err.message).slice(0, 300), abandon ? "abandon" : "a_envoyer",
              new Date(t.getTime() + essais * 5 * 60000).toISOString(), e.id).run();
      console.error(`envoi ${e.id} (${e.genre}) : ${err.message}`);
      if (abandon) await pushover(env, "Cursus Connect - abonnement",
        `Un courriel ${e.genre === "confirmation" ? "de confirmation" : "d'alerte"} aux abonnes n'a pas pu partir apres ${ESSAIS_MAX} essais : ${String(err.message).slice(0, 150)}`, 1);
    }
  }
  if (etatParti) await env.ETAT.prepare(`INSERT INTO compteurs (cle, n, valeur) VALUES ('derniere_notif', 0, ?)
    ON CONFLICT(cle) DO UPDATE SET valeur = excluded.valeur`).bind(t.toISOString()).run();
}

async function envoyerTem(env, e) {
  const entetes = [{ key: "Reply-To", value: REPONSE_SUPPORT }];
  if (e.genre === "etat") {
    const lien = `${baseVigie(env)}/abonnement/desinscrire?j=${e.jeton}&l=${langueAbo(e.langue)}`;
    entetes.push({ key: "List-Unsubscribe", value: `<${lien}>` }, { key: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" });
  }
  const r = await fetch("https://api.scaleway.com/transactional-email/v1alpha1/regions/fr-par/emails", {
    method: "POST",
    headers: { "X-Auth-Token": env.SCW_TEM_CLE, "Content-Type": "application/json" },
    body: JSON.stringify({ from: { email: env.ABONNEMENT_EXPEDITEUR, name: ABO[langueAbo(e.langue)].expediteur },
      to: [{ email: e.email }], subject: e.sujet, text: e.texte, html: e.html, project_id: env.SCW_PROJET,
      additional_headers: entetes }),
  });
  if (!r.ok) throw new Error(`Scaleway TEM : HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
}

