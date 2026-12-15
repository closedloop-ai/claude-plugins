import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { cropComparedImages, decodePng, diffImages, encodePng, pixelHash, pngHash } from "../../handoff/scripts/png-diff.mjs";

const VERSION = 1;
const TARGET_ID = /^[a-z0-9][a-z0-9._-]{0,119}$/i;
const OUTPUTS = ["before", "after", "diff", "crop"];

function readPrevious(file, mode) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data.version === VERSION && data.mode === mode && Array.isArray(data.targets)) {
      return new Map(data.targets.map(target => [target.id, target]));
    }
  } catch { /* A missing or unreadable cache can be rebuilt from the captures. */ }
  return new Map();
}

function readCapture(file, root) {
  try {
    const bytes = readFileSync(path.resolve(root, file));
    return { bytes, hash: pngHash(bytes) };
  } catch (error) {
    return { error: error.code ?? "unreadable" };
  }
}

function compareTarget(target, root, out, previous, pixels) {
  const captures = [target.before, target.after].map(file => readCapture(file, root));
  const problems = captures.flatMap((capture, index) => capture.error ? [`${OUTPUTS[index]} capture ${capture.error}`] : []);
  if (problems.length) return { id: target.id, verdict: "ERROR", problems };
  const [before, after] = captures;
  const fileBase = `images/${pngHash(target.id).slice(0, 20)}`;
  const images = Object.fromEntries(OUTPUTS.map(kind => [kind, `${fileBase}-${kind}.png`]));
  if (previous?.before?.hash === before.hash && previous.after?.hash === after.hash
    && (previous.verdict === "MATCH" || previous.verdict === "DIFF" && OUTPUTS.every(kind => existsSync(path.join(out, images[kind]))))) {
    return { ...previous, ...(previous.verdict === "DIFF" ? { images } : {}) };
  }

  let decoded;
  try {
    decoded = captures.map(({ bytes, hash }) => {
      if (!pixels.has(hash)) {
        const image = decodePng(bytes);
        // Retain only the most recent decoded pair to bound memory across targets.
        if (pixels.size >= 2) pixels.delete(pixels.keys().next().value);
        pixels.set(hash, { image, pixels: pixelHash(image) });
      }
      return pixels.get(hash);
    });
  } catch (error) {
    return { id: target.id, verdict: "ERROR", problems: [String(error.message).replace(/\s+/g, " ")] };
  }
  const result = { id: target.id, before: { hash: before.hash, pixels: decoded[0].pixels },
    after: { hash: after.hash, pixels: decoded[1].pixels } };
  if (result.before.pixels === result.after.pixels) return { ...result, verdict: "MATCH", differing: 0 };
  const compared = diffImages(decoded[0].image, decoded[1].image);
  const crop = cropComparedImages(compared);
  mkdirSync(path.join(out, "images"), { recursive: true });
  for (const [kind, bytes] of Object.entries({ before: before.bytes, after: after.bytes,
    diff: encodePng(compared.images[2]), crop: crop.png })) {
    writeFileSync(path.join(out, images[kind]), bytes);
  }
  return { ...result, verdict: "DIFF", differing: compared.differing, bounds: compared.bounds, images };
}

function verdictLine(target) {
  if (target.verdict === "ERROR") return `ERROR ${target.id} ${target.problems.join(", ")}`;
  if (target.verdict === "DIFF") return `DIFF ${target.id} ${target.differing} pixels ${target.images.crop}`;
  return `MATCH ${target.id} 0 pixels`;
}

function htmlText(text) {
  return text.replace(/[&<>"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);
}

function htmlReport(targets, summary) {
  const sections = targets.map(target => {
    const screenshots = target.verdict === "DIFF" ? ["before", "after", "diff"].map(kind =>
      `<figure><figcaption>${kind}</figcaption><img loading="lazy" alt="${kind} capture" src="${target.images[kind]}"></figure>`).join("") : "";
    return `<section><h2>${htmlText(verdictLine(target))}</h2>${screenshots}</section>`;
  });
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Pixel parity</title>
<style>body{font:1rem system-ui,sans-serif;margin:2rem}figure{margin:1rem 0;overflow:auto}</style>
<h1>Pixel parity</h1><p>${htmlText(summary)}</p>${sections.join("\n")}</html>\n`;
}

/** Compare the explicitly listed PNG captures and write their exact verdicts and human-readable report. */
export function compareCaptures({ mode, listFile, out }) {
  const items = JSON.parse(readFileSync(listFile, "utf8"));
  if (!Array.isArray(items) || !items.length || items.some(target => typeof target?.id !== "string" || !TARGET_ID.test(target.id)
    || typeof target.before !== "string" || !target.before || typeof target.after !== "string" || !target.after)
    || new Set(items.map(target => target.id)).size !== items.length) {
    throw new Error("The target list needs unique ids and a before and after capture path for each target");
  }
  mkdirSync(out, { recursive: true });
  const results = path.join(out, "results.json");
  const previous = readPrevious(results, mode);
  const pixels = new Map();
  const targets = items.map(target => compareTarget(target, path.dirname(listFile), out, previous.get(target.id), pixels));
  const matching = targets.filter(target => target.verdict === "MATCH").length;
  const ok = matching === targets.length;
  const summary = `${mode.toUpperCase()} ${ok ? "PASS" : "DIFF"} ${matching}/${targets.length} targets identical`;
  writeFileSync(results, `${JSON.stringify({ version: VERSION, mode, targets }, null, 2)}\n`);
  writeFileSync(path.join(out, "verdicts.txt"), `${[...targets.map(verdictLine), summary].join("\n")}\n`);
  writeFileSync(path.join(out, "report.html"), htmlReport(targets, summary));
  return { ok, summary, targets };
}

if (isEntryPoint(import.meta.url)) {
  try {
    const [mode, listFile, out, ...extra] = process.argv.slice(2);
    if (!["compare", "prove"].includes(mode) || !listFile || !out || extra.length) {
      throw new Error("Usage: pixel-parity.mjs compare|prove <targets.json> <output-dir>");
    }
    const result = compareCaptures({ mode, listFile, out });
    process.stdout.write(`${result.summary}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
