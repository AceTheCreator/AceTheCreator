// Generates assets/metrics-dark.svg and assets/metrics-light.svg from the GitHub GraphQL API.
//
//   GITHUB_TOKEN=... node scripts/generate.mjs        # real data
//   node scripts/generate.mjs --mock                  # fake data, for previewing the design
//
// Env: GITHUB_USERNAME (default AceTheCreator), METRICS_TZ (IANA timezone, default Africa/Lagos)

import { mkdir, writeFile } from "node:fs/promises";
import { icons } from "./icons.mjs";

const LOGIN = process.env.GITHUB_USERNAME || "AceTheCreator";
const TZ = process.env.METRICS_TZ || "Africa/Lagos";
const OUT_DIR = new URL("../assets/", import.meta.url);
const DAY = 86_400_000;

// ───────────────────────────── data ─────────────────────────────

async function gql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${process.env.GITHUB_TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "profile-metrics",
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`GitHub API: ${JSON.stringify(json.errors || json)}`);
  return json.data;
}

async function fetchData() {
  if (!process.env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set (or run with --mock)");
  const now = Date.now();
  const iso = (t) => new Date(t).toISOString();

  const { user } = await gql(
    `query($login: String!, $from30: DateTime!, $from90: DateTime!) {
      user(login: $login) {
        id login name createdAt
        followers { totalCount }
        contributionsCollection {
          contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
        }
        c30: contributionsCollection(from: $from30) {
          totalCommitContributions
          commitContributionsByRepository(maxRepositories: 100) {
            contributions { totalCount }
            repository { name owner { login } primaryLanguage { name color } }
          }
        }
        c90: contributionsCollection(from: $from90) {
          commitContributionsByRepository(maxRepositories: 100) {
            contributions { totalCount }
            repository { nameWithOwner isPrivate primaryLanguage { name color } }
          }
        }
      }
    }`,
    { login: LOGIN, from30: iso(now - 30 * DAY), from90: iso(now - 90 * DAY) },
  );

  // Owned, non-fork repositories (paginated) for totals and language sizes.
  const repos = [];
  for (let cursor = null; ; ) {
    const { user: u } = await gql(
      `query($login: String!, $cursor: String) {
        user(login: $login) {
          repositories(ownerAffiliations: OWNER, isFork: false, first: 100, after: $cursor) {
            totalCount
            pageInfo { hasNextPage endCursor }
            nodes {
              diskUsage stargazerCount
              languages(first: 10, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name color } } }
            }
          }
        }
      }`,
      { login: LOGIN, cursor },
    );
    repos.push(...u.repositories.nodes);
    if (!u.repositories.pageInfo.hasNextPage) break;
    cursor = u.repositories.pageInfo.endCursor;
  }

  // Timestamps of your commits in the last 30 days, from each repo's default branch.
  const repos30 = user.c30.commitContributionsByRepository;
  const timestamps = [];
  for (let i = 0; i < repos30.length; i += 20) {
    const chunk = repos30.slice(i, i + 20);
    const fields = chunk
      .map(
        ({ repository: r }, k) => `r${k}: repository(owner: ${JSON.stringify(r.owner.login)}, name: ${JSON.stringify(r.name)}) {
          defaultBranchRef { target { ... on Commit {
            history(first: 100, since: $since, author: { id: $uid }) { nodes { authoredDate } }
          } } }
        }`,
      )
      .join("\n");
    const data = await gql(`query($since: GitTimestamp!, $uid: ID!) { ${fields} }`, {
      since: iso(now - 30 * DAY),
      uid: user.id,
    });
    for (const repo of Object.values(data)) {
      for (const c of repo?.defaultBranchRef?.target?.history?.nodes ?? []) timestamps.push(c.authoredDate);
    }
  }

  // Most used languages: bytes across owned repositories.
  const langBytes = new Map();
  for (const r of repos)
    for (const { size, node } of r.languages.edges) {
      const cur = langBytes.get(node.name) ?? { name: node.name, color: node.color, value: 0 };
      cur.value += size;
      langBytes.set(node.name, cur);
    }

  // Recent language activity: commits in the last 30 days, by each repo's main language.
  const recent = new Map();
  for (const { contributions, repository: r } of repos30) {
    const l = r.primaryLanguage;
    if (!l) continue;
    const cur = recent.get(l.name) ?? { name: l.name, color: l.color, value: 0 };
    cur.value += contributions.totalCount;
    recent.set(l.name, cur);
  }

  const calendar = user.contributionsCollection.contributionCalendar;
  return {
    login: user.login,
    createdAt: user.createdAt,
    followers: user.followers.totalCount,
    repoCount: repos.length,
    diskKB: repos.reduce((s, r) => s + r.diskUsage, 0),
    stars: repos.reduce((s, r) => s + r.stargazerCount, 0),
    contributionsYear: calendar.totalContributions,
    commits30: user.c30.totalCommitContributions,
    activeRepos90: user.c90.commitContributionsByRepository.length,
    weeks: calendar.weeks.map((w) => w.contributionDays.map((d) => d.contributionCount)),
    timestamps,
    topLangs: [...langBytes.values()],
    recentLangs: [...recent.values()],
    // Private repositories are counted in the totals above but never named.
    activeRepos: user.c90.commitContributionsByRepository
      .filter((c) => !c.repository.isPrivate)
      .sort((a, b) => b.contributions.totalCount - a.contributions.totalCount)
      .slice(0, 4)
      .map(({ repository: r }) => ({ name: r.nameWithOwner, lang: r.primaryLanguage })),
  };
}

function mockData() {
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const weeks = Array.from({ length: 53 }, () =>
    Array.from({ length: 7 }, () => (rand() < 0.45 ? 0 : Math.floor(rand() ** 2 * 26))),
  );
  const timestamps = Array.from({ length: 180 }, () => {
    const h = rand() < 0.8 ? 9 + Math.floor(rand() * 13) : Math.floor(rand() * 24);
    return new Date(Date.UTC(2026, 11, 1 + Math.floor(rand() * 28), h - 1, 0)).toISOString();
  });
  return {
    login: LOGIN,
    createdAt: "2018-06-01T00:00:00Z",
    followers: 146,
    repoCount: 84,
    diskKB: 912_000,
    stars: 389,
    contributionsYear: 1243,
    commits30: 180,
    activeRepos90: 9,
    weeks,
    timestamps,
    topLangs: [
      { name: "TypeScript", color: "#3178c6", value: 515 },
      { name: "JavaScript", color: "#f1e05a", value: 393 },
      { name: "CSS", color: "#563d7c", value: 72 },
      { name: "HTML", color: "#e34c26", value: 17 },
      { name: "SCSS", color: "#c6538c", value: 1.2 },
      { name: "MDX", color: "#fcb32c", value: 0.8 },
      { name: "Dockerfile", color: "#384d54", value: 0.7 },
      { name: "Shell", color: "#89e051", value: 0.1 },
      { name: "Go", color: "#00ADD8", value: 0.1 },
    ],
    recentLangs: [
      { name: "TypeScript", color: "#3178c6", value: 120 },
      { name: "JavaScript", color: "#f1e05a", value: 40 },
      { name: "MDX", color: "#fcb32c", value: 15 },
      { name: "CSS", color: "#563d7c", value: 5 },
    ],
    activeRepos: [
      { name: "AceTheCreator/apiuikit", lang: { name: "TypeScript", color: "#3178c6" } },
      { name: "AceTheCreator/schyma", lang: { name: "TypeScript", color: "#3178c6" } },
      { name: "asyncapi/asyncapi-react", lang: { name: "TypeScript", color: "#3178c6" } },
      { name: "AceTheCreator/AceTheCreator", lang: { name: "JavaScript", color: "#f1e05a" } },
    ],
  };
}

// ──────────────────────────── helpers ────────────────────────────

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (n) => n.toLocaleString("en-US");
const pct = (p) => (p > 0 && p < 0.1 ? "<0.1%" : `${p.toFixed(1)}%`);
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function shares(items, limit) {
  const sorted = [...items].sort((a, b) => b.value - a.value);
  const total = sorted.reduce((s, x) => s + x.value, 0) || 1;
  const top = sorted.slice(0, limit);
  const rest = sorted.slice(limit).reduce((s, x) => s + x.value, 0);
  if (rest > 0) top.push({ name: "Other", color: "#8b949e", value: rest });
  return top.map((x) => ({ ...x, color: x.color || "#8b949e", pct: (x.value / total) * 100 }));
}

function since(dateStr) {
  const months = Math.floor((Date.now() - new Date(dateStr)) / (30.44 * DAY));
  if (months < 12) return `${months} month${months === 1 ? "" : "s"} ago`;
  const years = Math.floor(months / 12);
  return `${years} year${years === 1 ? "" : "s"} ago`;
}

function bytes(kb) {
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(1)} GB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function utcOffsetLabel() {
  const part = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" })
    .formatToParts(new Date())
    .find((p) => p.type === "timeZoneName");
  return (part?.value || "GMT").replace("GMT", "UTC");
}

function bucket(timestamps) {
  const hours = Array(24).fill(0);
  const days = Array(7).fill(0);
  const f = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23", weekday: "short" });
  const dayIndex = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  for (const t of timestamps) {
    const parts = Object.fromEntries(f.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    hours[Number(parts.hour) % 24]++;
    days[dayIndex[parts.weekday]]++;
  }
  return { hours, days };
}

// Contribution levels 0–4, from quartiles of your non-zero days.
function leveler(weeks) {
  const nonZero = weeks.flat().filter((c) => c > 0).sort((a, b) => a - b);
  const q = (p) => nonZero[Math.floor((nonZero.length - 1) * p)] ?? 1;
  const [q1, q2, q3] = [q(0.25), q(0.5), q(0.75)];
  return (c) => (c <= 0 ? 0 : c <= q1 ? 1 : c <= q2 ? 2 : c <= q3 ? 3 : 4);
}

function shade(hex, f) {
  const n = parseInt(hex.slice(1), 16);
  const ch = (s) => Math.round(((n >> s) & 255) * f);
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}

// ──────────────────────────── drawing ────────────────────────────

const THEMES = {
  dark: {
    title: "#58a6ff", text: "#8b949e", strong: "#c9d1d9", bar: "#26a641",
    axis: "#30363d", track: "#21262d",
    levels: ["#161b22", "#0e4429", "#006d32", "#26a641", "#39d353"],
  },
  light: {
    title: "#0969da", text: "#57606a", strong: "#24292f", bar: "#2da44e",
    axis: "#d0d7de", track: "#eaeef2",
    levels: ["#ebedf0", "#9be9a8", "#40c463", "#30a14e", "#216e39"],
  },
};

const icon = (name, x, y, size, color) =>
  `<g transform="translate(${x},${y}) scale(${size / 16})" fill="${color}">${icons[name]
    .map((d) => `<path d="${d}"/>`)
    .join("")}</g>`;

const text = (x, y, s, cls, extra = "") => `<text x="${x}" y="${y}" class="${cls}" ${extra}>${esc(s)}</text>`;

function heading(x, y, iconName, label, t) {
  return icon(iconName, x, y - 18, 22, t.title) + text(x + 32, y, label, "h");
}

function barChart({ x, y, width, height, values, labels, t }) {
  const max = Math.max(1, ...values);
  const slot = width / values.length;
  const bw = Math.min(26, slot * 0.68);
  let out = `<line x1="${x}" y1="${y + height}" x2="${x + width}" y2="${y + height}" stroke="${t.axis}"/>`;
  values.forEach((v, i) => {
    const cx = x + slot * i + slot / 2;
    const h = v ? Math.max(4, (v / max) * (height - 22)) : 0;
    if (v) {
      out += `<rect x="${(cx - bw / 2).toFixed(1)}" y="${(y + height - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${t.bar}"/>`;
      out += text(cx.toFixed(1), (y + height - h - 6).toFixed(1), v, "m", 'text-anchor="middle"');
    } else {
      out += `<rect x="${(cx - bw / 2).toFixed(1)}" y="${y + height - 3}" width="${bw.toFixed(1)}" height="3" rx="1.5" fill="${t.axis}"/>`;
    }
    out += text(cx.toFixed(1), y + height + 18, labels[i], "m", 'text-anchor="middle"');
  });
  return out;
}

function isoCalendar({ x, y, weeks, t }) {
  const level = leveler(weeks);
  const max = Math.max(1, ...weeks.flat());
  const a = 13.4; // horizontal step
  const b = 6.7; //  vertical step
  const ox = x + 7 * a;
  const oy = y + 44;
  const p = (i, j) => [ox + (i - j) * a, oy + (i + j) * b];
  const pts = (arr) => arr.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(" ");
  const cells = [];
  weeks.forEach((days, i) => days.forEach((c, j) => cells.push({ i, j, c })));
  cells.sort((m, n) => m.i + m.j - (n.i + n.j));
  let out = "";
  const g = 0.08; // gap between tiles
  for (const { i, j, c } of cells) {
    const h = c ? 3 + 36 * Math.sqrt(c / max) : 0;
    const col = t.levels[level(c)];
    const up = ([px, py]) => [px, py - h];
    const [n, e, s, w] = [p(i + g, j + g), p(i + 1 - g, j + g), p(i + 1 - g, j + 1 - g), p(i + g, j + 1 - g)];
    if (h) {
      out += `<polygon points="${pts([w, s, up(s), up(w)])}" fill="${shade(col, 0.72)}"/>`;
      out += `<polygon points="${pts([s, e, up(e), up(s)])}" fill="${shade(col, 0.55)}"/>`;
    }
    out += `<polygon points="${pts([n, e, s, w].map(up))}" fill="${col}"/>`;
  }
  return out;
}

function render(d, t) {
  const { hours, days } = bucket(d.timestamps);
  const level = leveler(d.weeks);
  const lastDays = d.weeks.flat().slice(-12);
  const L = 24; // left column x
  const R = 530; // right column x
  const parts = [];

  // ── Left column: profile
  parts.push(icon("person", L, 22, 24, t.title), text(L + 34, 43, d.login, "name"));
  lastDays.forEach((c, k) => {
    parts.push(`<rect x="${458 - (11 - k) * 16}" y="28" width="12" height="12" rx="3" fill="${t.levels[level(c)]}"/>`);
  });
  const stats = [
    ["clock", `Joined GitHub ${since(d.createdAt)}`],
    ["repo", `${fmt(d.repoCount)} Repositories`],
    ["pulse", `${fmt(d.activeRepos90)} Active repos (90d)`],
    ["database", `${bytes(d.diskKB)} disk used`],
    ["git-commit", `${fmt(d.contributionsYear)} Contributions (1y)`],
    ["graph", `${fmt(d.commits30)} Commits (30d)`],
    ["star", `${fmt(d.stars)} Stars`],
    ["people", `${fmt(d.followers)} Followers`],
  ];
  stats.forEach(([ic, label], k) => {
    const sx = k < 4 ? L : L + 240;
    const sy = 86 + (k % 4) * 32;
    parts.push(icon(ic, sx, sy - 13, 17, t.text), text(sx + 28, sy, label, "s"));
  });

  // ── Left column: coding habits
  parts.push(heading(L, 250, "pulse", "Coding habits and recent activity", t));
  parts.push(text(470, 248, utcOffsetLabel(), "small", 'text-anchor="end"'));
  parts.push(text(L, 282, "Commit activity per time of the day", "sub"));
  parts.push(
    barChart({
      x: L, y: 296, width: 446, height: 150, values: hours,
      labels: hours.map((_, h) => String(h).padStart(2, "0")), t,
    }),
  );
  parts.push(text(L, 510, "Commit activity per day", "sub"));
  parts.push(
    barChart({
      x: L, y: 524, width: 200, height: 130, values: days,
      labels: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], t,
    }),
  );
  parts.push(text(L + 246, 510, "Recent language activity", "sub"));
  shares(d.recentLangs, 4)
    .slice(0, 4)
    .forEach((l, k) => {
      const ly = 546 + k * 38;
      parts.push(
        text(L + 246, ly, l.name, "s"),
        text(470, ly, pct(l.pct), "s", 'text-anchor="end"'),
        `<rect x="${L + 246}" y="${ly + 8}" width="200" height="8" rx="4" fill="${t.track}"/>`,
        `<rect x="${L + 246}" y="${ly + 8}" width="${Math.max(8, 2 * l.pct).toFixed(1)}" height="8" rx="4" fill="${l.color}"/>`,
      );
    });

  // ── Right column: contributions calendar
  parts.push(heading(R, 43, "calendar", "Contributions calendar", t));
  parts.push(isoCalendar({ x: R + 4, y: 60, weeks: d.weeks.slice(-26), t }));

  // ── Right column: most used languages
  const top = shares(d.topLangs, 8);
  parts.push(heading(R, 370, "code", "Most used languages", t));
  let bx = R;
  parts.push(`<clipPath id="langbar"><rect x="${R}" y="388" width="446" height="10" rx="5"/></clipPath><g clip-path="url(#langbar)">`);
  for (const l of top) {
    const w = (l.pct / 100) * 446;
    parts.push(`<rect x="${bx.toFixed(1)}" y="388" width="${(w + 0.5).toFixed(1)}" height="10" fill="${l.color}"/>`);
    bx += w;
  }
  parts.push("</g>");
  top.forEach((l, k) => {
    const lx = R + (k % 3) * 152;
    const ly = 428 + Math.floor(k / 3) * 28;
    parts.push(
      `<circle cx="${lx + 5}" cy="${ly - 5}" r="5" fill="${l.color}"/>`,
      `<text x="${lx + 16}" y="${ly}" class="s"><tspan class="strong">${esc(clip(l.name, 12))}</tspan> ${esc(pct(l.pct))}</text>`,
    );
  });

  // ── Right column: most active repositories
  parts.push(heading(R, 548, "repo", "Most active repositories", t));
  d.activeRepos.forEach((r, k) => {
    const ry = 588 + k * 34;
    parts.push(icon("repo", R, ry - 14, 18, t.text), text(R + 28, ry, clip(r.name, 34), "repo"));
    if (r.lang) {
      parts.push(
        `<circle cx="${R + 352}" cy="${ry - 5}" r="5" fill="${r.lang.color || "#8b949e"}"/>`,
        text(R + 364, ry, clip(r.lang.name, 12), "s"),
      );
    }
  });

  const W = 1000;
  const H = 730;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<style>
  text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif; fill: ${t.text}; }
  .name { font-size: 26px; font-weight: 700; fill: ${t.title}; }
  .h { font-size: 22px; font-weight: 600; fill: ${t.title}; }
  .sub { font-size: 15px; fill: ${t.strong}; opacity: .85; }
  .s { font-size: 16px; }
  .strong { fill: ${t.strong}; }
  .repo { font-size: 16px; font-weight: 600; fill: ${t.strong}; }
  .small { font-size: 13px; }
  .m { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; }
</style>
${parts.join("\n")}
</svg>
`;
}

// ───────────────────────────── main ─────────────────────────────

const data = process.argv.includes("--mock") ? mockData() : await fetchData();
await mkdir(OUT_DIR, { recursive: true });
for (const [name, theme] of Object.entries(THEMES)) {
  await writeFile(new URL(`metrics-${name}.svg`, OUT_DIR), render(data, theme));
}
console.log(`Wrote metrics-dark.svg and metrics-light.svg for ${data.login} (${data.timestamps.length} commits bucketed)`);
