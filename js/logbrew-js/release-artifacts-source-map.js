import { isJsonObject } from "./release-artifacts-common.js";
import path from "node:path";

/**
 * @import { JsonObject } from "./release-artifacts-common.js"
 * @typedef {{ readonly column: number, readonly line: number }} SectionOffset
 * @typedef {{ readonly mappings: string, readonly names: unknown, readonly sources: readonly unknown[] }} RegularSourceMap
 * @typedef {{ readonly map: RegularSourceMap, readonly offset: SectionOffset }} SourceMapSection
 * @typedef {{ readonly sourcePrefixes: readonly string[], readonly stripSourcesContent: boolean }} SourceMapPrivacyOptions
 * @typedef {{
 *   readonly changedSources: boolean,
 *   readonly payload: JsonObject,
 *   readonly strippedSourcesContent: boolean
 * }} PrivacyStripResult
 * @typedef {{ readonly error?: string, readonly section?: SourceMapSection }} SectionParseResult
 * @typedef {{ readonly errors: readonly string[], readonly sections: readonly SourceMapSection[] }} IndexedSectionInspection
 * @typedef {{ readonly errors: readonly string[], readonly warnings: readonly string[] }} SourceMapValidation
 */

const NO_ITEMS = 0;
const MIN_OFFSET = 0;
const ONE_LINE = 1;

/**
 * @param {JsonObject} payload
 * @returns {boolean}
 */
function isIndexedSourceMap(payload) {
  return "sections" in payload;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isNonNegativeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_OFFSET;
}

/**
 * @param {unknown} value
 * @returns {SectionOffset | undefined}
 */
function parseSectionOffset(value) {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const { column, line } = value;
  if (!isNonNegativeInteger(line) || !isNonNegativeInteger(column)) {
    return undefined;
  }
  return { column, line };
}

/**
 * @param {JsonObject} map
 * @param {SectionOffset} offset
 * @returns {SectionParseResult}
 */
function parseRegularSectionMap(map, offset) {
  const { mappings, names, sources } = map;
  if (!Array.isArray(sources)) {
    return { error: "indexed source map section sources must be an array" };
  }
  if (typeof mappings !== "string") {
    return { error: "indexed source map section mappings must be a string" };
  }
  /** @type {readonly unknown[]} */
  const sourceList = sources;
  return { section: { map: { mappings, names, sources: sourceList }, offset } };
}

/**
 * @param {unknown} map
 * @param {SectionOffset} offset
 * @returns {SectionParseResult}
 */
function parseSectionMap(map, offset) {
  if (!isJsonObject(map)) {
    return { error: "indexed source map section map must be a JSON object" };
  }
  if ("sections" in map) {
    return { error: "nested indexed source maps are not supported" };
  }
  if (map["version"] === undefined) {
    return { error: "indexed source map section version is required" };
  }
  return parseRegularSectionMap(map, offset);
}

/**
 * @param {unknown} entry
 * @returns {SectionParseResult}
 */
function parseSectionEntry(entry) {
  if (!isJsonObject(entry)) {
    return { error: "indexed source map section must be a JSON object" };
  }
  if ("url" in entry) {
    return { error: "indexed source map sections with external url are not supported" };
  }
  const offset = parseSectionOffset(entry["offset"]);
  if (offset === undefined) {
    return { error: "indexed source map section offset must contain non-negative integer line and column" };
  }
  return parseSectionMap(entry["map"], offset);
}

/**
 * @param {readonly SourceMapSection[]} sections
 * @returns {string[]}
 */
function indexedContentErrors(sections) {
  let sourceCount = NO_ITEMS;
  let hasMappings = false;
  for (const { map } of sections) {
    sourceCount += map.sources.length;
    if (map.mappings !== "") {
      hasMappings = true;
    }
  }
  return [
    ...(sourceCount === NO_ITEMS ? ["source map sources must be a non-empty array"] : []),
    ...(hasMappings ? [] : ["source map mappings must be a non-empty string"])
  ];
}

/**
 * @param {readonly unknown[]} entries
 * @returns {IndexedSectionInspection}
 */
function collectParsedSections(entries) {
  /** @type {string[]} */
  const errors = [];
  /** @type {SourceMapSection[]} */
  const sections = [];
  for (const entry of entries) {
    const parsed = parseSectionEntry(entry);
    if (parsed.error !== undefined && !errors.includes(parsed.error)) {
      errors.push(parsed.error);
    }
    if (parsed.section !== undefined) {
      sections.push(parsed.section);
    }
  }
  return { errors, sections };
}

/**
 * @param {JsonObject} payload
 * @returns {IndexedSectionInspection}
 */
function inspectIndexedSections(payload) {
  const { sections: rawSections } = payload;
  if (!Array.isArray(rawSections) || rawSections.length === NO_ITEMS) {
    return { errors: ["indexed source map sections must be a non-empty array"], sections: [] };
  }
  /** @type {readonly unknown[]} */
  const entries = rawSections;
  const { errors, sections } = collectParsedSections(entries);
  return {
    errors: errors.length > NO_ITEMS ? errors : indexedContentErrors(sections),
    sections
  };
}

/**
 * @param {JsonObject} payload
 * @returns {boolean}
 */
function hasSourceMapSourcesContent(payload) {
  if ("sourcesContent" in payload) {
    return true;
  }
  const { sections } = payload;
  if (!Array.isArray(sections)) {
    return false;
  }
  /** @type {readonly unknown[]} */
  const entries = sections;
  return entries.some((entry) => isJsonObject(entry) && isJsonObject(entry["map"]) && "sourcesContent" in entry["map"]);
}

/**
 * @param {JsonObject} payload
 * @returns {number}
 */
function sourceMapSourceCount(payload) {
  let count = Array.isArray(payload["sources"]) ? payload["sources"].length : NO_ITEMS;
  const { sections } = payload;
  if (!Array.isArray(sections)) {
    return count;
  }
  /** @type {readonly unknown[]} */
  const entries = sections;
  for (const entry of entries) {
    if (isJsonObject(entry) && isJsonObject(entry["map"]) && Array.isArray(entry["map"]["sources"])) {
      count += entry["map"]["sources"].length;
    }
  }
  return count;
}

/**
 * @param {JsonObject} payload
 * @returns {string[]}
 */
function runtimeInjectionSourceMapErrors(payload) {
  if (isIndexedSourceMap(payload)) {
    const { errors } = inspectIndexedSections(payload);
    return [
      ...(payload["version"] === undefined ? ["source map version is required"] : []),
      ...errors
    ];
  }
  const { mappings } = payload;
  if (typeof mappings !== "string" || mappings === "") {
    return ["source map mappings must be a non-empty string before runtime Debug ID injection"];
  }
  return [];
}

/**
 * @param {JsonObject} payload
 * @param {boolean} allowSourcesContent
 * @returns {SourceMapValidation}
 */
function validateSourceMapPayload(payload, allowSourcesContent) {
  const { mappings, sources, version } = payload;
  const hasSourcesContent = hasSourceMapSourcesContent(payload);
  const structureErrors = isIndexedSourceMap(payload)
    ? inspectIndexedSections(payload).errors
    : [
      ...(!Array.isArray(sources) || sources.length === NO_ITEMS ? ["source map sources must be a non-empty array"] : []),
      ...(typeof mappings !== "string" || mappings === "" ? ["source map mappings must be a non-empty string"] : [])
    ];
  return {
    errors: [
      ...(version === undefined ? ["source map version is required"] : []),
      ...structureErrors,
      ...(hasSourcesContent && !allowSourcesContent
        ? ["source map contains sourcesContent; rerun with --allow-sources-content only if policy permits it"]
        : [])
    ],
    warnings:
      hasSourcesContent && allowSourcesContent
        ? ["source map contains sourcesContent; ensure app policy permits source upload"]
        : []
  };
}

/**
 * @param {string} source
 * @param {readonly string[]} prefixes
 * @returns {string}
 */
function sourceWithoutPrefix(source, prefixes) {
  const normalized = source.replaceAll("\\", "/");
  for (const prefix of prefixes) {
    const marker = `${prefix}/`;
    if (normalized === prefix) {
      return path.posix.basename(prefix);
    }
    if (normalized.startsWith(marker)) {
      return normalized.slice(marker.length);
    }
  }
  return source;
}

/**
 * @param {JsonObject} payload
 * @param {readonly string[]} prefixes
 * @returns {unknown[] | undefined}
 */
function sourcesWithoutPrefixes(payload, prefixes) {
  const { sources } = payload;
  if (prefixes.length === NO_ITEMS || !Array.isArray(sources)) {
    return undefined;
  }
  /** @type {readonly unknown[]} */
  const original = sources;
  const updated = original.map((source) => (typeof source === "string" ? sourceWithoutPrefix(source, prefixes) : source));
  return JSON.stringify(updated) === JSON.stringify(original) ? undefined : updated;
}

/**
 * @param {JsonObject} payload
 * @param {SourceMapPrivacyOptions} options
 * @returns {PrivacyStripResult}
 */
function stripSingleMapPrivacy(payload, { sourcePrefixes, stripSourcesContent }) {
  const updatedSources = sourcesWithoutPrefixes(payload, sourcePrefixes);
  const changedSources = updatedSources !== undefined;
  const strippedSourcesContent = stripSourcesContent && "sourcesContent" in payload;
  if (!changedSources && !strippedSourcesContent) {
    return { changedSources: false, payload, strippedSourcesContent: false };
  }
  const withSources = updatedSources === undefined ? payload : { ...payload, sources: updatedSources };
  if (!strippedSourcesContent) {
    return { changedSources, payload: { ...withSources }, strippedSourcesContent: false };
  }
  const keys = Object.keys(withSources).filter((key) => key !== "sourcesContent");
  return {
    changedSources,
    payload: Object.fromEntries(keys.map((key) => [key, withSources[key]])),
    strippedSourcesContent: true
  };
}

/**
 * @param {readonly unknown[]} sections
 * @param {SourceMapPrivacyOptions} options
 * @returns {{ readonly changed: boolean, readonly changedSources: boolean, readonly sections: unknown[], readonly strippedSourcesContent: boolean }}
 */
function stripSectionsPrivacy(sections, options) {
  let changed = false;
  let changedSources = false;
  let strippedSourcesContent = false;
  const updated = sections.map((entry) => {
    if (!isJsonObject(entry) || !isJsonObject(entry["map"])) {
      return entry;
    }
    const stripped = stripSingleMapPrivacy(entry["map"], options);
    if (!stripped.changedSources && !stripped.strippedSourcesContent) {
      return entry;
    }
    changed = true;
    changedSources ||= stripped.changedSources;
    strippedSourcesContent ||= stripped.strippedSourcesContent;
    return { ...entry, map: stripped.payload };
  });
  return { changed, changedSources, sections: updated, strippedSourcesContent };
}

/**
 * @param {JsonObject} payload
 * @param {SourceMapPrivacyOptions} options
 * @returns {PrivacyStripResult}
 */
function stripSourceMapPrivacy(payload, options) {
  const topLevel = stripSingleMapPrivacy(payload, options);
  const { sections } = topLevel.payload;
  if (!Array.isArray(sections)) {
    return topLevel;
  }
  /** @type {readonly unknown[]} */
  const entries = sections;
  const strippedSections = stripSectionsPrivacy(entries, options);
  return {
    changedSources: topLevel.changedSources || strippedSections.changedSources,
    payload: strippedSections.changed ? { ...topLevel.payload, sections: strippedSections.sections } : topLevel.payload,
    strippedSourcesContent: topLevel.strippedSourcesContent || strippedSections.strippedSourcesContent
  };
}

/**
 * @param {unknown} entry
 * @returns {unknown}
 */
function shiftSectionEntry(entry) {
  if (!isJsonObject(entry)) {
    return entry;
  }
  const offset = parseSectionOffset(entry["offset"]);
  if (offset === undefined) {
    return entry;
  }
  return { ...entry, offset: { ...offset, line: offset.line + ONE_LINE } };
}

/**
 * @param {JsonObject} payload
 * @returns {JsonObject}
 */
function shiftSourceMapGeneratedLines(payload) {
  const { mappings, sections } = payload;
  if (Array.isArray(sections)) {
    /** @type {readonly unknown[]} */
    const entries = sections;
    return { ...payload, sections: entries.map((entry) => shiftSectionEntry(entry)) };
  }
  if (typeof mappings === "string") {
    return { ...payload, mappings: `;${mappings}` };
  }
  return payload;
}

export {
  hasSourceMapSourcesContent,
  inspectIndexedSections,
  isIndexedSourceMap,
  runtimeInjectionSourceMapErrors,
  shiftSourceMapGeneratedLines,
  sourceMapSourceCount,
  stripSourceMapPrivacy,
  validateSourceMapPayload
};
