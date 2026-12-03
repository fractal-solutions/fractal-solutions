#!/usr/bin/env node
/**
 * Builds assets/top-languages.svg from the public repositories of a GitHub user.
 *
 * Why self-hosted? Third-party GitHub stats instances keep disappearing or
 * hitting billing/rate limits. This script only needs the token that GitHub
 * Actions already provides, so the card can refresh forever at no cost.
 *
 * Usage:
 *   GITHUB_TOKEN=... node .github/scripts/generate-top-languages.mjs
 *
 * Optional env vars:
 *   PROFILE_LOGIN  GitHub user to read (default: fractal-solutions)
 *   OUT            Output path (default: assets/top-languages.svg)
 *   TOP_N          Optional row cap; 0 shows every language (default: 0)
 *   EXCLUDE_LANGS  Optional comma-separated languages to ignore (default: none)
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const LOGIN = process.env.PROFILE_LOGIN ?? "fractal-solutions";
const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
const OUT = resolve(process.env.OUT ?? "assets/top-languages.svg");
const TOP_N = Math.max(0, Number.parseInt(process.env.TOP_N ?? "0", 10));
const EXCLUDED = new Set(
  (process.env.EXCLUDE_LANGS ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean),
);

const COLOR_FALLBACK = {
  "c": "#555555",
  "c#": "#178600",
  "c++": "#f34b7d",
  "css": "#563d7c",
  "dart": "#00B4AB",
  "go": "#00ADD8",
  "haskell": "#5e5086",
  "html": "#e34c26",
  "java": "#b07219",
  "javascript": "#f1e05a",
  "jupyter notebook": "#DA5B0B",
  "kotlin": "#A97BFF",
  "lua": "#000080",
  "php": "#4F5D95",
  "python": "#3572A5",
  "ruby": "#701516",
  "rust": "#dea584",
  "scss": "#c6538c",
  "shell": "#89e051",
  "swift": "#F05138",
  "typescript": "#3178c6",
  "vue": "#41b883",
  "zig": "#ec915c",
};

const QUERY = /* GraphQL */ `
  query TopLanguages($login: String!, $after: String) {
    user(login: $login) {
      repositories(
        first: 100
        after: $after
        ownerAffiliations: [OWNER]
        isFork: false
        privacy: PUBLIC
        orderBy: { field: PUSHED_AT, direction: DESC }
      ) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          name
          isArchived
          languages(first: 25, orderBy: { field: SIZE, direction: DESC }) {
            edges {
              size
              node {
                name
                color
              }
            }
          }
        }
      }
    }
    rateLimit {
      remaining
      resetAt
    }
  }
`;

if (!TOKEN) {
  console.error(
    "GITHUB_TOKEN (or GH_TOKEN) is required. GitHub Actions provides one automatically.",
  );
  process.exit(1);
}

async function graphql(variables) {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "fractal-solutions-top-languages",
    },
    body: JSON.stringify({ query: QUERY, variables }),
  });

  const payload = await response.json();
  if (!response.ok || payload.errors) {
    const detail = payload.errors?.map((error) => error.message).join("; ");
    throw new Error(
      `GitHub GraphQL request failed (${response.status}): ${detail ?? "unknown error"}`,
    );
  }
  return payload.data;
}

function formatBytes(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatPercent(value) {
  if (value > 0 && value < 0.1) return "<0.1%";
  if (value < 1) return `${value.toFixed(2)}%`;
  return `${value.toFixed(1)}%`;
}

function escapeXml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[character],
  );
}

function colorFor(name, color) {
  return color || COLOR_FALLBACK[name.toLowerCase()] || "#7AA2F7";
}

const totals = new Map();
let repoCount = 0;
let archivedSkipped = 0;
let after = null;

for (;;) {
  const data = await graphql({ login: LOGIN, after });
  const connection = data.user?.repositories;

  if (!connection) {
    throw new Error(`GitHub user "${LOGIN}" was not found.`);
  }

  for (const repo of connection.nodes) {
    if (repo.isArchived) {
      archivedSkipped += 1;
      continue;
    }

    repoCount += 1;

    for (const edge of repo.languages.edges) {
      const name = edge.node.name;
      if (!name || EXCLUDED.has(name.toLowerCase())) continue;

      const current = totals.get(name) ?? {
        name,
        color: colorFor(name, edge.node.color),
        size: 0,
      };

      current.size += edge.size;
      if (!current.color && edge.node.color) current.color = edge.node.color;
      totals.set(name, current);
    }
  }

  if (!connection.pageInfo.hasNextPage) break;
  after = connection.pageInfo.endCursor;
}

const languages = [...totals.values()].sort((a, b) => b.size - a.size);
const totalBytes = languages.reduce((sum, language) => sum + language.size, 0);

if (languages.length === 0 || totalBytes === 0) {
  throw new Error("No language data returned by GitHub.");
}

let items = languages;
const remainder = TOP_N > 0 ? languages.slice(TOP_N) : [];

// Only create an "Other" row when an explicit cap leaves languages out.
if (TOP_N > 0 && remainder.length > 0) {
  items = languages.slice(0, TOP_N - 1);
  items.push({
    name: "Other",
    color: "#565F89",
    size: remainder.reduce((sum, language) => sum + language.size, 0),
    other: true,
  });
}

items = items.map((language) => ({
  ...language,
  percent: (language.size / totalBytes) * 100,
}));

const WIDTH = 860;
const PAD = 26;
const GAP = 30;
const COLS = items.length > 20 ? 3 : items.length > 8 ? 2 : 1;
const ROWS = Math.ceil(items.length / COLS);
const ROW_HEIGHT = 40;
const HEADER_HEIGHT = 88;
const HEIGHT = HEADER_HEIGHT + ROWS * ROW_HEIGHT + PAD;
const COLUMN_WIDTH = (WIDTH - PAD * 2 - GAP * (COLS - 1)) / COLS;
const UPDATED = new Date().toISOString().slice(0, 10);
const SUBTITLE = `${repoCount} public repositories · ${languages.length} languages · ${formatBytes(totalBytes)} of code · updated ${UPDATED}`;

const rows = items
  .map((language, index) => {
    const column = Math.floor(index / ROWS);
    const row = index % ROWS;
    const x = PAD + column * (COLUMN_WIDTH + GAP);
    const y = HEADER_HEIGHT + row * ROW_HEIGHT;
    const barWidth = Math.max(
      2,
      (COLUMN_WIDTH * language.percent) / 100,
    );

    return `
    <g>
      <circle cx="${(x + 5).toFixed(1)}" cy="${(y + 9).toFixed(1)}" r="5" fill="${escapeXml(language.color)}" />
      <text x="${(x + 18).toFixed(1)}" y="${(y + 13).toFixed(1)}" fill="#C0CAF5" font-size="13" font-weight="600">${escapeXml(language.name)}</text>
      <text x="${(x + COLUMN_WIDTH).toFixed(1)}" y="${(y + 13).toFixed(1)}" fill="#7AA2F7" font-size="12" text-anchor="end">${escapeXml(formatPercent(language.percent))}</text>
      <rect x="${x.toFixed(1)}" y="${(y + 22).toFixed(1)}" width="${COLUMN_WIDTH.toFixed(1)}" height="7" rx="3.5" fill="#24283B" />
      <rect x="${x.toFixed(1)}" y="${(y + 22).toFixed(1)}" width="${barWidth.toFixed(1)}" height="7" rx="3.5" fill="${escapeXml(language.color)}" />
    </g>`;
  })
  .join("");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-labelledby="title desc" font-family="ui-monospace, SFMono-Regular, 'JetBrains Mono', Consolas, monospace">
  <title id="title">Languages for ${escapeXml(LOGIN)}</title>
  <desc id="desc">${escapeXml(`${SUBTITLE}. ${items.map((language) => `${language.name} ${formatPercent(language.percent)}`).join(", ")}.`)}</desc>
  <defs>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#7AA2F7" />
      <stop offset="50%" stop-color="#BB9AF7" />
      <stop offset="100%" stop-color="#7DCFFF" />
    </linearGradient>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" rx="14" fill="#1A1B26" />
  <rect x="0.5" y="0.5" width="${WIDTH - 1}" height="${HEIGHT - 1}" rx="13.5" fill="none" stroke="#2A2E42" />
  <rect x="0" y="0" width="${WIDTH}" height="3" rx="1.5" fill="url(#accent)" />
  <text x="${PAD}" y="40" fill="#C0CAF5" font-size="18" font-weight="700">Languages</text>
  <text x="${PAD}" y="62" fill="#565F89" font-size="11">${escapeXml(SUBTITLE)}</text>
  <line x1="${PAD}" y1="76" x2="${WIDTH - PAD}" y2="76" stroke="#2A2E42" />
  ${rows}
</svg>
`;

await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, svg, "utf8");

console.log(`Wrote ${OUT}`);
console.log(`Repositories: ${repoCount} (skipped ${archivedSkipped} archived)`);
for (const language of items) {
  console.log(
    `  ${language.name.padEnd(20)} ${formatPercent(language.percent).padStart(7)}  ${formatBytes(language.size)}`,
  );
}
