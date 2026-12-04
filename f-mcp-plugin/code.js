// F-MCP ATezer Bridge - MCP Plugin
// Bridges Figma API to MCP clients via plugin UI window
// Supports: Variables, Components, Styles, and more
// Uses postMessage to communicate with UI, bypassing worker sandbox limitations
// Puppeteer can access UI iframe's window context to retrieve data

// v1.8.0+: Plugin version reported in WebSocket "ready" handshake.
// Keep in sync with package.json and src/core/version.ts.
var FMCP_PLUGIN_VERSION = '1.10.3';

// ---------------------------------------------------------------------------
// Shared pure helpers (compat + honest-result slice). Function declarations are
// hoisted, so every scanner below can use them. They only read values BY NAME:
// host objects (nodes, styles, variables) expose just ["id"] to Object.keys.
// ---------------------------------------------------------------------------
function fmcpIsMixed(v) {
  try { return typeof figma !== 'undefined' && figma.mixed !== undefined && v === figma.mixed; } catch (e) { return false; }
}

// Plain-data deep copy of API values (effects, paints, reactions, style fields).
// Copies keys generically (never whitelists), maps figma.mixed to 'mixed', drops
// functions, tolerates throwing getters and cycles.
function fmcpClone(v, depth, seen) {
  depth = depth || 0;
  if (v === null || v === undefined) return v;
  var t = typeof v;
  if (t === 'symbol') return fmcpIsMixed(v) ? 'mixed' : String(v.description || 'symbol');
  if (t === 'function') return undefined;
  if (t !== 'object') return v;
  if (depth > 12) return '[max depth]';
  seen = seen || [];
  if (seen.indexOf(v) !== -1) return '[circular]';
  seen.push(v);
  var out;
  if (Array.isArray(v)) {
    out = [];
    for (var i = 0; i < v.length; i++) {
      var item;
      try { item = fmcpClone(v[i], depth + 1, seen); } catch (e) { item = { __error: true, message: String(e && e.message || e) }; }
      out.push(item === undefined ? null : item);
    }
  } else {
    out = {};
    var keys = [];
    try { keys = Object.keys(v); } catch (e) { keys = []; }
    for (var k = 0; k < keys.length; k++) {
      var val;
      try { val = fmcpClone(v[keys[k]], depth + 1, seen); } catch (e2) { val = { __error: true, message: String(e2 && e2.message || e2) }; }
      if (val !== undefined) out[keys[k]] = val;
    }
  }
  seen.pop();
  return out;
}

// One top-level note instead of per-node markers: how many nodes had children cut at the depth cap.
// A deep read (opts._budget) also reports what its node budget / the request deadline left unopened.
function fmcpWithDepthSummary(data, opts, depth) {
  if (opts && opts._cut && opts._cut.nodes > 0) data._depthTruncated = { depth: depth, nodes: opts._cut.nodes };
  if (opts && opts._budget && opts._budget.nodesCut > 0) {
    data._budgetTruncated = {
      reason: opts._budget.reason,
      limit: opts._budget.reason === 'deadline' ? opts._budget.deadlineMs : opts._budget.limit,
      limitUnit: opts._budget.reason === 'deadline' ? 'ms' : 'nodes',
      nodesCut: opts._budget.nodesCut,
      hint: 'Nodes marked budgetTruncated were not opened (their children are unread; nodesCut counts those nodes, not their descendants). Read them by id with nodeId, or lower depth.'
    };
  }
  return data;
}

// Depth caps of GET_DOCUMENT_STRUCTURE / GET_NODE_CONTEXT: 3 for a plain read, 20 when the request carries deepRead:true.
var FMCP_PLAIN_MAX_DEPTH = 3;
var FMCP_DEEP_MAX_DEPTH = 20;
// A deep read opens at most this many nodes; the rest is reported (_budgetTruncated), not read.
var FMCP_DEEP_NODE_BUDGET = 20000;
// UI-side timeout of GET_NODE_CONTEXT (ui.html), for the deadline when the request carries none.
var FMCP_DEEP_DEFAULT_UI_TIMEOUT = 90000;

// Node budget + deadline of one deep read; shared by every branch of the (parallel) tree walk.
function fmcpDeepBudget(msg) {
  var margin = typeof FMCP_READ_DEADLINE_MARGIN_MS === 'number' ? FMCP_READ_DEADLINE_MARGIN_MS : 4000;
  var deadline = typeof msg.__fmcpDeadline === 'number' ? msg.__fmcpDeadline : Date.now() + FMCP_DEEP_DEFAULT_UI_TIMEOUT - margin;
  return { limit: FMCP_DEEP_NODE_BUDGET, deadline: deadline, deadlineMs: Math.max(0, deadline - Date.now()), visited: 0, nodesCut: 0, reason: null };
}

// The effective depth of a request and the depthClamped notice (null when nothing was lowered).
// A plain read keeps the original {requested, applied} shape; a deep read adds reason + hint.
function fmcpDepthRequest(msg) {
  var deepRead = msg.deepRead === true;
  var cap = deepRead ? FMCP_DEEP_MAX_DEPTH : FMCP_PLAIN_MAX_DEPTH;
  var depth = Math.min(Math.max(msg.depth != null ? msg.depth : 1, 0), cap);
  var clamped = null;
  if (msg.depth != null && Number(msg.depth) > cap) {
    clamped = { requested: Number(msg.depth), applied: depth };
    if (deepRead) {
      clamped.reason = 'maxDepth';
      clamped.hint = 'depth is capped at ' + cap + ' (deep read).';
    }
  }
  return { depth: depth, deepRead: deepRead, clamped: clamped };
}

// Non-empty string style id (figma.mixed / '' / undefined are all "no single style").
function fmcpHasStyleId(node, prop) {
  try { var s = node[prop]; return typeof s === 'string' && s !== ''; } catch (e) { return false; }
}

// Is paint #index of node[field] ('fills'|'strokes') bound to a color variable?
// node.boundVariables.<field> is index-aligned with the paints array (verified
// live); SolidPaint.boundVariables.color covers the paint-level form.
function fmcpPaintIsBound(node, field, paint, index) {
  try {
    var nbv = node.boundVariables && node.boundVariables[field];
    if (nbv && (Array.isArray(nbv) ? nbv[index] : true)) return true;
  } catch (e) { /* ignore */ }
  try {
    var pbv = paint && paint.boundVariables;
    if (pbv && pbv.color) return true;
  } catch (e2) { /* ignore */ }
  return false;
}

// Classify every paint of node[field] without ever calling a non-solid paint
// "hardcoded": SOLID paints are bound / styled / unbound; GRADIENT_*, IMAGE,
// VIDEO, PATTERN, SHADER and unknown newer types are only counted by type.
// skipHidden: ignore paints with visible === false.
function fmcpClassifyPaints(node, field, skipHidden) {
  var res = { solidBound: 0, solidStyled: 0, solidUnbound: 0, unboundIndexes: [], nonSolid: {}, nonSolidTotal: 0, mixed: false, boundIds: [] };
  var paints;
  try { paints = node[field]; } catch (e) { return res; }
  if (fmcpIsMixed(paints)) { res.mixed = true; return res; }
  if (!Array.isArray(paints)) return res;
  var styled = fmcpHasStyleId(node, field === 'fills' ? 'fillStyleId' : 'strokeStyleId');
  for (var i = 0; i < paints.length; i++) {
    var p = paints[i];
    if (!p) continue;
    if (skipHidden && p.visible === false) continue;
    if (p.type === 'SOLID') {
      if (fmcpPaintIsBound(node, field, p, i)) {
        res.solidBound++;
        try {
          var nb = node.boundVariables && node.boundVariables[field];
          var al = Array.isArray(nb) ? nb[i] : nb;
          if (!al && p.boundVariables) al = p.boundVariables.color;
          res.boundIds.push((al && al.id) || 'unknown');
        } catch (e3) { res.boundIds.push('unknown'); }
      } else if (styled) {
        res.solidStyled++;
        try { res.boundIds.push('style:' + node[field === 'fills' ? 'fillStyleId' : 'strokeStyleId']); } catch (e4) { res.boundIds.push('style'); }
      } else {
        res.solidUnbound++;
        res.unboundIndexes.push(i);
      }
    } else {
      var tn = typeof p.type === 'string' ? p.type : 'UNKNOWN';
      res.nonSolid[tn] = (res.nonSolid[tn] || 0) + 1;
      res.nonSolidTotal++;
    }
  }
  return res;
}

var FMCP_TYPOGRAPHY_FIELDS = ['fontSize', 'fontFamily', 'fontStyle', 'fontWeight', 'lineHeight', 'letterSpacing', 'paragraphSpacing', 'paragraphIndent'];

// Which typography fields of a text node are bound to variables.
function fmcpBoundTypographyFields(node) {
  var out = [];
  try {
    var bv = node.boundVariables;
    if (!bv) return out;
    for (var i = 0; i < FMCP_TYPOGRAPHY_FIELDS.length; i++) {
      if (bv[FMCP_TYPOGRAPHY_FIELDS[i]]) out.push(FMCP_TYPOGRAPHY_FIELDS[i]);
    }
  } catch (e) { /* ignore */ }
  return out;
}

// How a TEXT node gets its typography: 'style' (one text style), 'variables'
// (typography variables, no style), 'mixed-styled' / 'mixed-unstyled' (several
// ranges, resolved per range), 'mixed' (ranges not resolvable), or 'none'.
function fmcpTextTypographySource(node) {
  var sid;
  try { sid = node.textStyleId; } catch (e) { sid = ''; }
  if (typeof sid === 'string' && sid !== '') return 'style';
  if (fmcpIsMixed(sid)) {
    try {
      if (typeof node.getStyledTextSegments === 'function') {
        var segs = node.getStyledTextSegments(['textStyleId']);
        if (Array.isArray(segs) && segs.length > 0) {
          var all = true;
          for (var i = 0; i < segs.length; i++) {
            var s = segs[i] && segs[i].textStyleId;
            if (!(typeof s === 'string' && s !== '')) { all = false; break; }
          }
          return all ? 'mixed-styled' : 'mixed-unstyled';
        }
      }
    } catch (e2) { /* fall through */ }
    return 'mixed';
  }
  if (fmcpBoundTypographyFields(node).indexOf('fontSize') !== -1) return 'variables';
  return 'none';
}

// Effects: counts of bound / styled / unbound effects (any effect type, incl. GLASS, NOISE, TEXTURE).
function fmcpClassifyEffects(node) {
  var res = { total: 0, bound: 0, styled: 0, unbound: 0, mixed: false };
  var effects;
  try { effects = node.effects; } catch (e) { return res; }
  if (fmcpIsMixed(effects)) { res.mixed = true; return res; }
  if (!Array.isArray(effects)) return res;
  var styled = fmcpHasStyleId(node, 'effectStyleId');
  for (var i = 0; i < effects.length; i++) {
    var ef = effects[i];
    if (!ef) continue;
    res.total++;
    var isBound = false;
    try { isBound = !!(ef.boundVariables && Object.keys(ef.boundVariables).length > 0); } catch (e2) { /* ignore */ }
    if (isBound) res.bound++;
    else if (styled) res.styled++;
    else res.unbound++;
  }
  return res;
}

// Text fill colour source for a TEXT node (single fill list or per-range fills when mixed).
function fmcpTextColorState(node) {
  var cls = fmcpClassifyPaints(node, 'fills', false);
  if (!cls.mixed) {
    if (cls.solidBound + cls.solidStyled + cls.solidUnbound === 0) return null;
    return cls.solidUnbound === 0 ? 'bound' : 'unbound';
  }
  try {
    if (typeof node.getStyledTextSegments === 'function') {
      var segs = node.getStyledTextSegments(['fills', 'fillStyleId']);
      if (Array.isArray(segs) && segs.length > 0) {
        var allBound = true;
        for (var i = 0; i < segs.length; i++) {
          var seg = segs[i] || {};
          var segStyled = typeof seg.fillStyleId === 'string' && seg.fillStyleId !== '';
          var fl = Array.isArray(seg.fills) ? seg.fills : [];
          for (var j = 0; j < fl.length; j++) {
            if (fl[j] && fl[j].type === 'SOLID' && !segStyled && !(fl[j].boundVariables && fl[j].boundVariables.color)) allBound = false;
          }
        }
        return allBound ? 'bound' : 'unbound';
      }
    }
  } catch (e) { /* fall through */ }
  return 'mixed';
}

/**
 * v1.9.6: Post-execute scan — figma_execute sonrasında oluşturulan node'ları
 * otomatik tarayıp unbound fill/padding/radius/text-style tespit eder.
 * Skill direktifi "return { createdNodeIds: [...] }" diyor — plugin bunu okuyup
 * subtree'yi tarar. Violations varsa response'a _postExecuteScan field'ı eklenir,
 * server bunu _DESIGN_SYSTEM_VIOLATIONS_BLOCKING'e dönüştürür.
 */
async function postExecuteScan(result) {
  var nodeIds = [];
  if (result && typeof result === 'object') {
    if (Array.isArray(result.createdNodeIds)) nodeIds = result.createdNodeIds;
    else if (Array.isArray(result.nodeIds)) nodeIds = result.nodeIds;
    else if (Array.isArray(result.ids)) nodeIds = result.ids;
    else if (typeof result.frameId === 'string') nodeIds = [result.frameId];
    else if (typeof result.rootId === 'string') nodeIds = [result.rootId];
    else if (typeof result.nodeId === 'string') nodeIds = [result.nodeId];
  }
  if (nodeIds.length === 0) return null;

  var violations = [];
  var maxViolations = 10;
  var maxNodes = 500; // safety cap per subtree
  var totalChecked = 0;
  var violationsTotal = 0; // real count (the list itself stays capped)
  var nodesCappedRoots = 0;
  var nodesNotScanned = 0;
  var seenIds = {};            // roots may be nested: never scan (or count) a node twice
  var maxTotalNodes = 5000;    // total budget across all roots
  var unresolvedTexts = 0;     // texts whose ranges could not be read (neither pass nor fail)

  function addViolation(v) {
    violationsTotal++;
    if (violations.length < maxViolations) violations.push(v);
  }

  for (var i = 0; i < nodeIds.length; i++) {
    var root;
    try { root = await fmcpNodeById(nodeIds[i]); } catch (e) { fmcpForgetExtra(e); continue; }
    if (!root) continue;
    var stack = [root];
    var visited = 0;
    while (stack.length > 0 && visited < maxNodes && totalChecked < maxTotalNodes) {
      var n = stack.pop();
      if (!n) continue;
      if (n.id !== undefined) {
        if (seenIds[n.id]) continue;
        seenIds[n.id] = true;
      }
      visited++; totalChecked++;

      // Fill check (skip instances — their bindings come from main component).
      // Per paint: variable-bound, style-sourced and non-SOLID paints are not violations.
      if (n.type !== 'INSTANCE') {
        var fc = fmcpClassifyPaints(n, 'fills', true);
        for (var fi = 0; fi < fc.solidUnbound; fi++) {
          addViolation({ nodeId: n.id, nodeName: n.name, category: 'UNBOUND_FILL', hint: 'setBoundVariableForPaint cagrisi eksik' });
        }
      }

      if ((n.type === 'FRAME' || n.type === 'COMPONENT' || n.type === 'SLOT') && n.boundVariables !== undefined) {
        var padProps = ['paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight'];
        for (var j = 0; j < padProps.length; j++) {
          if (typeof n[padProps[j]] === 'number' && n[padProps[j]] > 0 && !(n.boundVariables && n.boundVariables[padProps[j]])) {
            addViolation({ nodeId: n.id, nodeName: n.name, category: 'UNBOUND_PADDING', prop: padProps[j], value: n[padProps[j]] });
          }
        }
        var radProps = ['cornerRadius', 'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius'];
        for (var k = 0; k < radProps.length; k++) {
          if (typeof n[radProps[k]] === 'number' && n[radProps[k]] > 0 && !(n.boundVariables && n.boundVariables[radProps[k]])) {
            addViolation({ nodeId: n.id, nodeName: n.name, category: 'UNBOUND_RADIUS', prop: radProps[k], value: n[radProps[k]] });
          }
        }
        if (typeof n.itemSpacing === 'number' && n.itemSpacing > 0 && !(n.boundVariables && n.boundVariables.itemSpacing)) {
          addViolation({ nodeId: n.id, nodeName: n.name, category: 'UNBOUND_ITEMSPACING', value: n.itemSpacing });
        }
      }

      if (n.type === 'TEXT') {
        // text style, typography variables, or per-range styles all count as tokenized
        var src = fmcpTextTypographySource(n);
        if (src === 'none' || src === 'mixed-unstyled') {
          addViolation({ nodeId: n.id, nodeName: n.name, category: 'UNBOUND_TEXTSTYLE', sample: String(n.characters || '').slice(0, 30) });
        } else if (src === 'mixed') {
          unresolvedTexts++;
        }
      }

      if (n.children) {
        for (var ci = 0; ci < n.children.length; ci++) stack.push(n.children[ci]);
      }
    }
    if (stack.length > 0) { nodesCappedRoots++; nodesNotScanned += stack.length; }
  }

  var out = {
    scanned: true,
    rootsScanned: nodeIds.length,
    totalChecked: totalChecked,
    violationCount: violations.length,
    violations: violations,
    passed: violationsTotal === 0,
    hint: violationsTotal > 0
      ? '❌ v1.9.6 post-execute scan: ' + violationsTotal + ' unbound node tespit edildi. Kodu duzelt — her node icin setBoundVariable/setTextStyleIdAsync cagrisi eksik.'
      : '✅ v1.9.6 post-execute scan: Tum node\'lar bound.',
  };
  // Optional honesty fields (additive): real count + which caps were hit.
  out.violationsTotal = violationsTotal;
  if (violationsTotal > violations.length) out.violationsCapped = true;
  if (unresolvedTexts > 0) out.unresolvedTexts = unresolvedTexts; // ranges unreadable: neither passed nor failed
  if (nodesCappedRoots > 0) {
    out.nodesCapped = true;
    out.nodesCappedRoots = nodesCappedRoots;
    out.nodesNotScanned = nodesNotScanned; // lower bound: queued nodes never visited
    out.maxNodesPerRoot = maxNodes;
  }
  return out;
}

// v1.9.5: Metadata summary builder for returnMode='summary' (screenshotsuz)
async function buildNodeSummary(node, maxDepth) {
  var colorUsage = {}; // role → count
  var textRoleCount = {}; // styleId → { count, samples }
  var unboundHexCount = 0;
  var nonSolidFillCount = 0;
  var totalNodes = 0;
  var SCAN_DEPTH = 3;
  var unscannedChildren = 0; // direct children below the scan-depth cut (lower bound of unscanned nodes)
  var cutNodes = 0;

  function walk(n, depth) {
    totalNodes++;
    // Fill tracking: variable-bound, style-sourced, hardcoded SOLID, other paint types
    var fc = fmcpClassifyPaints(n, 'fills', true);
    for (var bi = 0; bi < fc.boundIds.length; bi++) {
      colorUsage[fc.boundIds[bi]] = (colorUsage[fc.boundIds[bi]] || 0) + 1;
    }
    unboundHexCount += fc.solidUnbound;
    nonSolidFillCount += fc.nonSolidTotal;
    if (n.type === 'TEXT') {
      var styleId;
      try { styleId = n.textStyleId; } catch (e) { styleId = ''; }
      if (fmcpIsMixed(styleId)) styleId = 'mixed';
      else styleId = styleId || 'inline';
      if (!textRoleCount[styleId]) textRoleCount[styleId] = { count: 0, samples: [] };
      textRoleCount[styleId].count++;
      if (textRoleCount[styleId].samples.length < 3) {
        textRoleCount[styleId].samples.push(String(n.characters || '').slice(0, 30));
      }
    }
    if (n.children && n.children.length > 0) {
      if (depth < SCAN_DEPTH) { // deep walk but capped
        for (var ci = 0; ci < n.children.length; ci++) walk(n.children[ci], depth + 1);
      } else {
        cutNodes++;
        unscannedChildren += n.children.length;
      }
    }
  }

  walk(node, 0);

  var sectionsOmitted = 0;
  function collectSections(n, depth) {
    if (depth > maxDepth) return null;
    var s = {
      name: n.name,
      type: n.type,
      size: n.width && n.height ? Math.round(n.width) + 'x' + Math.round(n.height) : null,
      childrenCount: n.children ? n.children.length : 0,
    };
    if (n.children && n.children.length > 0 && depth < maxDepth) {
      var items = [];
      for (var i = 0; i < n.children.length && i < 20; i++) {
        items.push(collectSections(n.children[i], depth + 1));
      }
      s.children = items;
      if (n.children.length > 20) { s.omitted = n.children.length - 20; sectionsOmitted += s.omitted; }
    }
    return s;
  }

  // Resolve variable names (best-effort)
  var dominantColors = [];
  var colorEntries = Object.keys(colorUsage).map(function (k) { return { role: k, usage: colorUsage[k] }; });
  colorEntries.sort(function (a, b) { return b.usage - a.usage; });
  var dominantStyles = [];
  for (var ci2 = 0; ci2 < colorEntries.length && dominantColors.length < 5; ci2++) {
    var role = colorEntries[ci2].role;
    if (role.indexOf('style:') === 0) continue;
    dominantColors.push({ variableId: role, usageCount: colorEntries[ci2].usage, bound: true });
  }
  for (var si2 = 0; si2 < colorEntries.length && dominantStyles.length < 5; si2++) {
    if (colorEntries[si2].role.indexOf('style:') === 0) {
      dominantStyles.push({ styleId: colorEntries[si2].role.slice(6), usageCount: colorEntries[si2].usage, source: 'style' });
    }
  }
  if (unboundHexCount > 0) {
    dominantColors.push({ variableId: '<hardcoded>', usageCount: unboundHexCount, bound: false });
  }

  var textRoles = [];
  var trKeys = Object.keys(textRoleCount);
  for (var tk = 0; tk < trKeys.length; tk++) {
    textRoles.push({ styleId: trKeys[tk], count: textRoleCount[trKeys[tk]].count, samples: textRoleCount[trKeys[tk]].samples });
  }

  var sections = collectSections(node, 0);
  var summary = {
    nodeId: node.id,
    name: node.name,
    type: node.type,
    dimensions: { width: Math.round(node.width || 0), height: Math.round(node.height || 0) },
    layoutMode: node.layoutMode || 'NONE',
    childrenCount: node.children ? node.children.length : 0,
    totalNodes: totalNodes,
    sections: sections,
    dominantColors: dominantColors,
    dominantStyles: dominantStyles,
    textRoles: textRoles.slice(0, 10),
    hint: "v1.9.5 summary: Metadata ozeti, gorsel yok. Layout karari icin yeter. Pixel dogrulama gerekirse returnMode='file' veya 'regions'.",
  };
  // Optional honesty field (additive, only when something was cut): every self-imposed cap with its numbers.
  var truncation = {};
  if (cutNodes > 0) truncation.scanDepth = { limit: SCAN_DEPTH, nodesCut: cutNodes, unscannedChildren: unscannedChildren };
  if (sectionsOmitted > 0) truncation.sectionChildrenOmitted = sectionsOmitted;
  if (colorEntries.length > dominantColors.length + dominantStyles.length) truncation.dominantColors = { shown: dominantColors.length + dominantStyles.length, total: colorEntries.length };
  if (textRoles.length > 10) truncation.textRoles = { shown: 10, total: textRoles.length };
  if (Object.keys(truncation).length > 0) summary.truncation = truncation;
  if (nonSolidFillCount > 0) summary.nonSolidFills = nonSolidFillCount; // gradients/images/etc: not counted as hardcoded
  return summary;
}

// Console log buffer for figma_get_console_logs (no CDP)
var __consoleLogBuffer = [];
var __consoleLogLimit = 200;
var __consoleLogDropped = 0; // lines pushed out of the ring buffer since the last clear
var _origLog = console.log, _origWarn = console.warn, _origError = console.error;
function _pushLog(level, args) {
  var arr = Array.prototype.slice.call(args);
  __consoleLogBuffer.push({ level: level, time: Date.now(), args: arr });
  if (__consoleLogBuffer.length > __consoleLogLimit) { __consoleLogBuffer.shift(); __consoleLogDropped++; }
}
console.log = function() { _pushLog('log', arguments); _origLog.apply(console, arguments); };
console.warn = function() { _pushLog('warn', arguments); _origWarn.apply(console, arguments); };
console.error = function() { _pushLog('error', arguments); _origError.apply(console, arguments); };

// ---- Structured failure fields on EVERY failed reply ------------------------------------------------
// A budget/network failure (fmcpReadBudget) carries {networkStalled, api, waitedMs, restFallback?}. The nine
// newer read handlers copy those fields into their reply; the many older catch blocks send only
// `error: message`. Instead of editing each catch block, the failure fields are remembered per error
// message and merged into the failed reply on its way through fmcpPost (one choke point).
// The message text itself never changes (an older bridge server matches on it).
var FMCP_EXTRA_MEMORY_MAX = 40;
var FMCP_EXTRA_MEMORY_TTL_MS = 120000;
var FMCP_EXTRA_RESERVED = { type: 1, requestId: 1, success: 1, error: 1 };
var fmcpRecentExtras = [];

var FMCP_EXTRA_SUBSTRING_MIN = 40;

// Only genuine network stalls are remembered (extra.networkStalled === true): other extras (nodeId, paints ...)
// are copied by the handlers that own them and must never attach to an unrelated reply.
function fmcpRememberExtra(message, extra) {
  if (typeof message !== 'string' || message.length < 8 || !extra || typeof extra !== 'object') return;
  if (extra.networkStalled !== true) return;
  fmcpRecentExtras.push({ message: message, extra: extra, at: Date.now() });
  while (fmcpRecentExtras.length > FMCP_EXTRA_MEMORY_MAX) fmcpRecentExtras.shift();
}

// A call site that swallows a stall (the request still succeeds) drops the entry so it cannot leak onto a
// later, unrelated failed reply.
function fmcpForgetExtra(e) {
  var extra = e && typeof e === 'object' ? e.fmcpExtra : null;
  if (!extra) return;
  for (var i = fmcpRecentExtras.length - 1; i >= 0; i--) {
    if (fmcpRecentExtras[i].extra === extra) fmcpRecentExtras.splice(i, 1);
  }
}

// Merges the remembered fields of the error behind `reply.error` into a failed reply (fields already
// on the reply win). The matching entry is consumed so one failure is never attributed twice.
function fmcpAttachFailureExtra(reply) {
  if (!reply || typeof reply !== 'object' || typeof reply.error !== 'string') return reply;
  if (reply.success !== false && !(typeof reply.type === 'string' && /_ERROR$/.test(reply.type))) return reply;
  var now = Date.now();
  var hit = -1;
  var hitExact = false;
  for (var i = fmcpRecentExtras.length - 1; i >= 0; i--) {
    var entry = fmcpRecentExtras[i];
    if (now - entry.at > FMCP_EXTRA_MEMORY_TTL_MS) { fmcpRecentExtras.splice(i, 1); if (hit > i) hit--; continue; }
    if (reply.error === entry.message) { hit = i; hitExact = true; break; }
    if (hit === -1 && entry.message.length >= FMCP_EXTRA_SUBSTRING_MIN && reply.error.indexOf(entry.message) !== -1) hit = i;
  }
  if (hit === -1) return reply;
  var found = fmcpRecentExtras.splice(hit, 1)[0];
  for (var k in found.extra) {
    if (Object.prototype.hasOwnProperty.call(found.extra, k) && !FMCP_EXTRA_RESERVED[k] && reply[k] === undefined) reply[k] = found.extra[k];
  }
  return reply;
}

// Every reply to the UI goes through fmcpPost (never figma.ui.postMessage directly): Figma's API objects
// may be read-only, so the choke point is an explicit function, not a patched method.
function fmcpPost(message, options) {
  try { fmcpAttachFailureExtra(message); } catch (e) { /* never block a reply */ }
  if (options === undefined) return figma.ui.postMessage(message);
  return figma.ui.postMessage(message, options);
}

console.log('🌉 [F-MCP ATezer Bridge] Plugin loaded and ready');

// Start compact; UI asks for dynamic resize based on content.
figma.showUI(__html__, { width: 200, height: 96, visible: true, themeColors: true });

// Send file identity to UI so it can include it in the WebSocket handshake.
// figma.fileKey dosya tam yüklenmeden undefined olabilir — kimlik gelene kadar
// artan aralıklarla yeniden dene, gelince son bir kez gönder ve dur.
function sendFileIdentity() {
  fmcpPost({
    type: 'FILE_IDENTITY',
    fileKey: figma.fileKey || null,
    fileName: figma.root.name || null
  });
}
sendFileIdentity();
var IDENTITY_RETRY_DELAYS = [1000, 3000, 8000, 20000, 60000];
(function retryIdentity(i) {
  if (figma.fileKey || i >= IDENTITY_RETRY_DELAYS.length) return;
  setTimeout(function() {
    sendFileIdentity();
    retryIdentity(i + 1);
  }, IDENTITY_RETRY_DELAYS[i]);
})(0);

// Restore saved Figma REST API token from clientStorage (persists across plugin restarts)
(async () => {
  try {
    var saved = await figma.clientStorage.getAsync('figmaRestToken');
    if (saved && typeof saved === 'object' && saved.token) {
      fmcpPost({
        type: 'RESTORE_TOKEN',
        token: saved.token,
        savedAt: saved.savedAt || 0,
        expiresAt: saved.expiresAt || 0
      });
      console.log('🌉 [F-MCP] Restored saved REST API token from clientStorage');
    }
  } catch (e) {
    console.warn('🌉 [F-MCP] Could not restore token:', e && e.message ? e.message : String(e));
  }
})();

// Immediately fetch and send variables data to UI
(async () => {
  try {
    console.log('🌉 [F-MCP ATezer Bridge] Fetching variables...');

    // FigJam does not support figma.variables API
    if (!figma.variables || typeof figma.variables.getLocalVariablesAsync !== 'function') {
      console.log('🌉 [F-MCP ATezer Bridge] Variables API not available (FigJam or limited editor), skipping variable load');
      fmcpPost({
        type: 'VARIABLES_DATA',
        data: {
          success: true,
          timestamp: Date.now(),
          fileKey: figma.fileKey || null,
          variables: [],
          variableCollections: [],
          _note: 'Variables API not available in this editor type'
        }
      });
      return;
    }

    // Get all local variables and collections
    const variables = await figma.variables.getLocalVariablesAsync();
    const collections = await figma.variables.getLocalVariableCollectionsAsync();

    console.log(`🌉 [F-MCP ATezer Bridge] Found ${variables.length} variables in ${collections.length} collections`);

    // Format the data
    const variablesData = {
      success: true,
      timestamp: Date.now(),
      fileKey: figma.fileKey || null,
      variables: variables.map(serializeVariable),
      variableCollections: collections.map(serializeCollection)
    };

    // Send to UI via postMessage
    fmcpPost({
      type: 'VARIABLES_DATA',
      data: variablesData
    });

    console.log('🌉 [F-MCP ATezer Bridge] Variables data sent to UI successfully');
    console.log('🌉 [F-MCP ATezer Bridge] UI iframe now has variables data accessible via window.__figmaVariablesData');

  } catch (error) {
    console.error('🌉 [F-MCP ATezer Bridge] Error fetching variables:', error);
    fmcpPost({
      type: 'ERROR',
      error: error.message || String(error)
    });
  }
})();

// Read one field by name; a throwing getter (removed/remote object) yields undefined.
function fmcpRead(obj, name) {
  try { return obj[name]; } catch (e) { return undefined; }
}

// Helper function to serialize a variable for response.
// Host objects expose only ["id"] to Object.keys, so every field is read BY NAME.
// valuesByMode is copied as-is (alias values stay explicit
// {type:'VARIABLE_ALIAS', id} objects; they are never resolved away). Every
// field below existed before except the additive remote / codeSyntax.
function serializeVariable(v) {
  var out = {
    id: v.id,
    name: v.name,
    key: v.key,
    resolvedType: v.resolvedType,
    valuesByMode: fmcpClone(fmcpRead(v, 'valuesByMode')),
    variableCollectionId: v.variableCollectionId,
    scopes: fmcpClone(fmcpRead(v, 'scopes')),
    description: v.description,
    hiddenFromPublishing: v.hiddenFromPublishing
  };
  var remote = fmcpRead(v, 'remote');
  if (remote !== undefined) out.remote = remote;
  var codeSyntax = fmcpRead(v, 'codeSyntax');
  if (codeSyntax !== undefined) out.codeSyntax = fmcpClone(codeSyntax);
  return out;
}

// Helper function to serialize a collection for response.
// Extended (brand/theme) collections carry their own values in variableOverrides
// ({variableId: {extendedModeId: value}}); without them a caller would read the
// parent's values as the theme's values.
function serializeCollection(c) {
  var modesRaw = fmcpRead(c, 'modes');
  var out = {
    id: c.id,
    name: c.name,
    key: c.key,
    modes: Array.isArray(modesRaw) ? modesRaw.map(function (m) {
      var mo = { modeId: m.modeId, name: m.name };
      var pm = fmcpRead(m, 'parentModeId');
      if (pm !== undefined) mo.parentModeId = pm;
      return mo;
    }) : modesRaw,
    defaultModeId: c.defaultModeId,
    variableIds: c.variableIds
  };
  var hidden = fmcpRead(c, 'hiddenFromPublishing');
  if (hidden !== undefined) out.hiddenFromPublishing = hidden;
  var remote = fmcpRead(c, 'remote');
  if (remote !== undefined) out.remote = remote;
  var isExt = fmcpRead(c, 'isExtension');
  if (isExt !== undefined) out.isExtension = isExt;
  if (isExt === true) {
    out.parentVariableCollectionId = fmcpRead(c, 'parentVariableCollectionId');
    out.rootVariableCollectionId = fmcpRead(c, 'rootVariableCollectionId');
    out.variableOverrides = fmcpClone(fmcpRead(c, 'variableOverrides')) || {};
  }
  return out;
}

// ALL_FILLS already covers the fill scopes (frame/shape/text). STROKE_COLOR is a
// separate group (not a fill scope) and 'FILL_COLOR' is not a VariableScope at all,
// so neither is a conflict. Returns the first conflicting scope name or null.
function fmcpScopeConflict(scopeArr) {
  if (!Array.isArray(scopeArr) || scopeArr.indexOf('ALL_FILLS') === -1) return null;
  var fillScopes = ['FRAME_FILL', 'SHAPE_FILL', 'TEXT_FILL'];
  for (var i = 0; i < fillScopes.length; i++) {
    if (scopeArr.indexOf(fillScopes[i]) !== -1) return fillScopes[i];
  }
  return null;
}

// Helper to convert hex color to Figma RGB (0-1 range)
function hexToFigmaRGB(hex) {
  // Remove # if present
  hex = hex.replace(/^#/, '');

  // Validate hex characters BEFORE parsing (prevents NaN values)
  if (!/^[0-9A-Fa-f]+$/.test(hex)) {
    throw new Error('Invalid hex color: "' + hex + '" contains non-hex characters. Use only 0-9 and A-F.');
  }

  // Parse hex values
  var r, g, b, a = 1;

  if (hex.length === 3) {
    // #RGB format
    r = parseInt(hex[0] + hex[0], 16) / 255;
    g = parseInt(hex[1] + hex[1], 16) / 255;
    b = parseInt(hex[2] + hex[2], 16) / 255;
  } else if (hex.length === 4) {
    // #RGBA format (CSS4 shorthand)
    r = parseInt(hex[0] + hex[0], 16) / 255;
    g = parseInt(hex[1] + hex[1], 16) / 255;
    b = parseInt(hex[2] + hex[2], 16) / 255;
    a = parseInt(hex[3] + hex[3], 16) / 255;
  } else if (hex.length === 6) {
    // #RRGGBB format
    r = parseInt(hex.substring(0, 2), 16) / 255;
    g = parseInt(hex.substring(2, 4), 16) / 255;
    b = parseInt(hex.substring(4, 6), 16) / 255;
  } else if (hex.length === 8) {
    // #RRGGBBAA format
    r = parseInt(hex.substring(0, 2), 16) / 255;
    g = parseInt(hex.substring(2, 4), 16) / 255;
    b = parseInt(hex.substring(4, 6), 16) / 255;
    a = parseInt(hex.substring(6, 8), 16) / 255;
  } else {
    throw new Error('Invalid hex color format: "' + hex + '". Expected 3, 4, 6, or 8 hex characters (e.g., #RGB, #RGBA, #RRGGBB, #RRGGBBAA).');
  }

  return { r: r, g: g, b: b, a: a };
}

// ============================================================================
// Honest results helpers (v1.10.2): safeSerialize, in-flight registry, prop matching
// Only ADDS optional response fields; existing fields/messages are unchanged.
// ============================================================================

var FMCP_SER_MAX_DEPTH = 10;
var FMCP_SER_MAX_ARRAY = 500;
var FMCP_SER_MAX_KEYS = 200;
var FMCP_SER_MAX_VALUES = 20000;
var FMCP_SER_MAX_CHARS = 2000000; // total string characters across one result
var FMCP_SER_BYTES_INLINE = 256;

// Real Figma nodes expose node-only methods; a plain object that merely has
// id/type/name keys must NOT be treated as a node. Property access on a removed
// node can throw, in which case it is still a node (plain objects do not throw here).
function fmcpIsFigmaNode(val) {
  try {
    return typeof val.exportAsync === 'function' || typeof val.getPluginData === 'function';
  } catch (e) {
    return true;
  }
}

function fmcpCompactNode(val) {
  var out = { __figmaNode: true };
  var fields = ['id', 'type', 'name'];
  // Variables and collections also carry getPluginData but are not scene nodes.
  var hostKind = null;
  try {
    if (typeof val.resolveForConsumer === 'function') hostKind = 'variable';
    else if (typeof val.getPluginData === 'function' && 'defaultModeId' in val && 'variableIds' in val) hostKind = 'variableCollection';
  } catch (e) { hostKind = null; }
  if (hostKind === 'variable') { out = { __figmaVariable: true }; fields = ['id', 'name', 'resolvedType', 'key']; }
  else if (hostKind === 'variableCollection') { out = { __figmaVariableCollection: true }; fields = ['id', 'name', 'key']; }
  for (var i = 0; i < fields.length; i++) {
    try { out[fields[i]] = val[fields[i]]; } catch (e) { out[fields[i]] = null; out.__unreadable = true; }
  }
  try { if (val.removed === true) out.removed = true; } catch (e) { out.removed = true; }
  return out;
}

function fmcpSerErr(e) {
  return { __error: true, message: e && e.message ? e.message : String(e) };
}

// Lossless-as-possible, never throws, never silent: every cut leaves a marker.
function fmcpSafeSerialize(val, depth, seen, st) {
  depth = depth || 0;
  seen = seen || [];
  st = st || { count: 0 };
  if (val === null || val === undefined) return val;
  var t = typeof val;
  if (t === 'boolean') return val;
  if (t === 'string') {
    st.chars = (st.chars || 0) + val.length;
    if (st.chars > FMCP_SER_MAX_CHARS) return { __truncated: true, reason: 'max total characters', maxChars: FMCP_SER_MAX_CHARS, length: val.length };
    return val;
  }
  if (t === 'number') return isFinite(val) ? val : { __nonFinite: String(val) };
  if (t === 'bigint') return val.toString();
  if (t === 'function') return '[function]';
  if (t === 'symbol') {
    try { if (typeof figma !== 'undefined' && val === figma.mixed) return { __mixed: true }; } catch (e) {}
    return { __symbol: String(val) };
  }

  if (fmcpIsFigmaNode(val)) return fmcpCompactNode(val);

  st.count++;
  if (st.count > FMCP_SER_MAX_VALUES) {
    // Say what was lost: kind and item count of the value that was replaced.
    var lostKind = Array.isArray(val) ? 'array' : 'object';
    var lostItems = null;
    try { lostItems = Array.isArray(val) ? val.length : Object.keys(val).length; } catch (e) { lostItems = null; }
    return { __truncated: true, reason: 'max total values', maxValues: FMCP_SER_MAX_VALUES, kind: lostKind, totalItems: lostItems };
  }
  if (depth > FMCP_SER_MAX_DEPTH) return { __truncated: true, reason: 'max depth', maxDepth: FMCP_SER_MAX_DEPTH, depth: depth };
  if (seen.indexOf(val) !== -1) return { __circular: true };

  seen.push(val);
  try {
    var tag = Object.prototype.toString.call(val);
    var i;

    if (tag === '[object Error]') {
      var errOut = {};
      try { errOut.name = val.name; } catch (e) { errOut.name = 'Error'; }
      try { errOut.message = val.message; } catch (e) { errOut.message = ''; }
      try {
        var st2 = val.stack;
        if (typeof st2 === 'string') {
          errOut.stack = st2.length > 2048 ? st2.slice(0, 2048) : st2;
          if (st2.length > 2048) { errOut.stackTruncated = true; errOut.stackLength = st2.length; }
        }
      } catch (e) {}
      // Own enumerable fields (code, nodeId, ...) and cause survive, like they did before.
      var errKeys = [];
      try { errKeys = Object.keys(val); } catch (e) { errKeys = []; }
      for (i = 0; i < errKeys.length && i < FMCP_SER_MAX_KEYS; i++) {
        var ek = errKeys[i];
        if (ek === 'name' || ek === 'message' || ek === 'stack') continue;
        try { errOut[ek] = val[ek] === undefined ? { __undefined: true } : fmcpSafeSerialize(val[ek], depth + 1, seen, st); } catch (e) { errOut[ek] = fmcpSerErr(e); }
      }
      try {
        if (val.cause !== undefined && errOut.cause === undefined) errOut.cause = fmcpSafeSerialize(val.cause, depth + 1, seen, st);
      } catch (e) { errOut.cause = fmcpSerErr(e); }
      return errOut;
    }

    if (tag === '[object RegExp]') return String(val);
    if (tag === '[object String]' || tag === '[object Number]' || tag === '[object Boolean]') {
      return fmcpSafeSerialize(val.valueOf(), depth + 1, seen, st);
    }

    if (tag === '[object Date]') {
      var ts = val.getTime();
      return isNaN(ts) ? { __invalidDate: true } : val.toISOString();
    }

    if (tag.indexOf('ArrayBuffer') !== -1 || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(val))) {
      var isBuf = tag.indexOf('ArrayBuffer') !== -1;
      var byteLength = val.byteLength;
      var bytesOut = { __bytes: true, type: tag.slice(8, -1), byteLength: byteLength };
      if (!isBuf && typeof val.length === 'number') bytesOut.length = val.length; // element count (not bytes)
      if (byteLength <= FMCP_SER_BYTES_INLINE) {
        try {
          var u8 = isBuf ? new Uint8Array(val) : new Uint8Array(val.buffer, val.byteOffset, byteLength);
          bytesOut.data = Array.prototype.slice.call(u8);
        } catch (e) { bytesOut.dataOmitted = true; }
      } else {
        bytesOut.dataOmitted = true;
        bytesOut.inlineLimit = FMCP_SER_BYTES_INLINE;
      }
      return bytesOut;
    }

    if (tag === '[object Map]') {
      var mapOut = { __map: true, size: val.size, entries: [] };
      val.forEach(function(v, k) {
        if (mapOut.entries.length < FMCP_SER_MAX_ARRAY) {
          try {
            mapOut.entries.push([fmcpSafeSerialize(k, depth + 1, seen, st), fmcpSafeSerialize(v, depth + 1, seen, st)]);
          } catch (e) { mapOut.entries.push(fmcpSerErr(e)); }
        }
      });
      if (val.size > FMCP_SER_MAX_ARRAY) { mapOut.__truncated = true; mapOut.kept = mapOut.entries.length; mapOut.totalItems = val.size; }
      return mapOut;
    }

    if (tag === '[object Set]') {
      var setOut = { __set: true, size: val.size, values: [] };
      val.forEach(function(v) {
        if (setOut.values.length < FMCP_SER_MAX_ARRAY) {
          try { setOut.values.push(fmcpSafeSerialize(v, depth + 1, seen, st)); } catch (e) { setOut.values.push(fmcpSerErr(e)); }
        }
      });
      if (val.size > FMCP_SER_MAX_ARRAY) { setOut.__truncated = true; setOut.kept = setOut.values.length; setOut.totalItems = val.size; }
      return setOut;
    }

    if (Array.isArray(val)) {
      var arrOut = [];
      var n = Math.min(val.length, FMCP_SER_MAX_ARRAY);
      for (i = 0; i < n; i++) {
        var item;
        try {
          item = val[i];
          arrOut.push(item === undefined ? { __undefined: true } : fmcpSafeSerialize(item, depth + 1, seen, st));
        } catch (e) { arrOut.push(fmcpSerErr(e)); }
      }
      if (val.length > FMCP_SER_MAX_ARRAY) arrOut.push({ __truncated: true, kept: FMCP_SER_MAX_ARRAY, totalItems: val.length });
      return arrOut;
    }

    var out = {};
    var keys;
    try { keys = Object.keys(val); } catch (e) { return fmcpSerErr(e); }
    var totalKeys = keys.length;
    if (totalKeys > FMCP_SER_MAX_KEYS) keys = keys.slice(0, FMCP_SER_MAX_KEYS);
    for (i = 0; i < keys.length; i++) {
      try {
        var fv = val[keys[i]];
        out[keys[i]] = fv === undefined ? { __undefined: true } : fmcpSafeSerialize(fv, depth + 1, seen, st);
      } catch (e) { out[keys[i]] = fmcpSerErr(e); }
    }
    if (totalKeys > FMCP_SER_MAX_KEYS) out.__truncatedKeys = { kept: FMCP_SER_MAX_KEYS, total: totalKeys };
    return out;
  } finally {
    seen.pop();
  }
}

// In-flight execute registry. A timed-out execute cannot be cancelled in the
// plugin sandbox; we only mark it and warn the next caller.
var fmcpInflight = {};
var fmcpInflightSeq = 0;
var FMCP_INFLIGHT_MAX = 50;        // registry size cap (oldest entries are evicted)
var FMCP_PREVIOUS_REPORT_MAX = 10; // entries listed in one response
var FMCP_INFLIGHT_STALE_MS = 10 * 60 * 1000;

// A timed-out execute whose promise never settles (e.g. a stalled Figma network call) must not read as
// "still running" forever: after the stale window it is marked stalled and evicted from the registry.
function fmcpEvictStalled() {
  var now = Date.now();
  for (var k in fmcpInflight) {
    if (!Object.prototype.hasOwnProperty.call(fmcpInflight, k)) continue;
    var e = fmcpInflight[k];
    if (e && e.timedOut === true && now - e.startedAt > FMCP_INFLIGHT_STALE_MS) {
      e.stalled = true;
      e.finishedAt = e.finishedAt || now;
      delete fmcpInflight[k];
    }
  }
}

function fmcpRegisterInflight(key, entry) {
  fmcpEvictStalled();
  fmcpInflight[key] = entry;
  var keys = Object.keys(fmcpInflight);
  if (keys.length > FMCP_INFLIGHT_MAX) {
    keys.sort(function (a, b) { return Number(a) - Number(b); });
    for (var i = 0; i < keys.length - FMCP_INFLIGHT_MAX; i++) {
      if (String(keys[i]) !== String(key)) delete fmcpInflight[keys[i]];
    }
  }
}

// Entries (key + entry) of executes still registered right now.
function fmcpOverlapStart() {
  fmcpEvictStalled();
  var list = [];
  for (var k in fmcpInflight) {
    if (Object.prototype.hasOwnProperty.call(fmcpInflight, k)) list.push({ key: k, entry: fmcpInflight[k] });
  }
  return list;
}

// Built when the response is sent: stillRunning reflects the live registry, not the start of this execute.
function fmcpPreviousReport(startList) {
  if (!startList || startList.length === 0) return null;
  fmcpEvictStalled();
  var now = Date.now();
  var items = [];
  var running = 0;
  for (var i = 0; i < startList.length; i++) {
    var e = startList[i].entry;
    var live = Object.prototype.hasOwnProperty.call(fmcpInflight, startList[i].key) && fmcpInflight[startList[i].key] === e;
    if (live) running++;
    if (items.length < FMCP_PREVIOUS_REPORT_MAX) {
      var item = {
        elapsedMs: (live ? now : (e.finishedAt || now)) - e.startedAt,
        timedOut: e.timedOut === true,
        startedAt: e.startedAt,
        stillRunning: live
      };
      if (live && now - e.startedAt > FMCP_INFLIGHT_STALE_MS) item.stale = true;
      if (e.stalled === true) { item.stale = true; item.stalled = true; }
      items.push(item);
    }
  }
  var out = { items: items, total: startList.length, stillRunningTotal: running };
  return out;
}

function fmcpAttachPrevious(resp, startList) {
  var rep = fmcpPreviousReport(startList);
  if (!rep) return;
  resp._previousStillRunning = rep.items;
  if (rep.total > rep.items.length) resp._previousStillRunningTotal = rep.total;
  resp._previousStillRunningNow = rep.stillRunningTotal;
}

function fmcpFileContext() {
  try {
    return { fileName: figma.root.name, fileKey: figma.fileKey || null };
  } catch (e) {
    return null;
  }
}

// Best effort: the user code is wrapped in "(async function() {\n" + code, so
// user line = reported line - 1. The sandbox stack format is unverified; if no
// eval frame is recognised nothing is returned.
function fmcpParseUserLine(stack) {
  if (!stack || typeof stack !== 'string') return null;
  var lines = stack.split('\n');
  for (var i = 0; i < lines.length; i++) {
    if (!/\beval\b/.test(lines[i])) continue;
    var m = lines[i].match(/<anonymous>:(\d+):(\d+)\)?\s*$/);
    if (m) {
      var line = parseInt(m[1], 10) - 1;
      if (line >= 1) return { line: line, column: parseInt(m[2], 10) };
    }
  }
  return null;
}

// Resolve a property name against componentProperties: exact name first, then
// the "Name#nodeId" suffix form used by TEXT/BOOLEAN/INSTANCE_SWAP properties.
// matches lists every candidate so callers can report ambiguity.
function fmcpResolveInstanceProp(props, name) {
  if (Object.prototype.hasOwnProperty.call(props, name) && props[name] !== undefined) return { key: name, matches: [name] };
  var matches = [];
  for (var k in props) {
    if (k.indexOf(name + '#') === 0) matches.push(k);
  }
  return { key: matches.length > 0 ? matches[0] : null, matches: matches };
}

// ---------------------------------------------------------------------------
// READ-EVERYTHING handlers (read-only, additive message types):
//   GET_NODE_JSON, GET_IMAGE_BYTES, GET_SELECTION, GET_ANNOTATIONS,
//   GET_DEV_RESOURCES, GET_MEASUREMENTS, GET_TEXT_SEGMENTS, GET_PLUGIN_DATA,
//   GET_REACTIONS.
// Rules: async APIs only (documentAccess is "dynamic-page"), host objects are
// read BY NAME (Object.keys on them returns only ["id"]), figma.mixed is
// reported as 'mixed', every cap is counted and reported, nothing is written.
// Each handler resolves to the `data` payload or throws (see fmcpReadFail).
// ---------------------------------------------------------------------------
var FMCP_READ_DEFAULT_MAX_NODES = 5000;
var FMCP_READ_MAX_NODES_LIMIT = 50000;
var FMCP_READ_DEFAULT_MAX_ITEMS = 2000;
// fmcpClone stops at depth 12; reactions nest deeper (CONDITIONAL blocks hold
// actions that hold blocks ...). Starting at -18 gives 30 levels of room.
var FMCP_READ_CLONE_START = -18;

// Failure with extra fields forwarded to the UI (ui.html copies every field of a failed result).
function fmcpReadFail(message, extra) {
  var e = new Error(message);
  e.fmcpExtra = extra || null;
  fmcpRememberExtra(message, e.fmcpExtra);
  return e;
}

// ---- Network budgets -------------------------------------------------------
// Several plugin APIs talk to Figma's servers (other pages, dev resources, libraries, exports).
// Measured live: they can stay pending for 30 s or more, or reject with "Unable to establish
// connection to Figma after 10 seconds". Every such await gets a budget SMALLER than the request's
// own UI timeout so the structured error below wins the race instead of an opaque TIMEOUT.
var FMCP_READ_BUDGETS = {
  getNode: 10000,
  loadPage: 15000,
  loadPageMax: 60000, // ceiling of the scaled loadPage budget (fmcpLoadPageBudget)
  categories: 5000,
  devResources: 12000,
  getBytes: 20000,
  getSize: 5000,
  exportJson: 60000,
  exportImage: 45000,
  // No fixed cap: loadAllPagesAsync is a local load that can legitimately take minutes on a big file.
  // Its budget is the request's own deadline only (fmcpReadBudget); without a known deadline it is not cut.
  loadAllPages: Infinity,
  teamLibrary: 20000,
  importByKey: 15000
};
// UI-side timeouts of the nine read requests (ui.html); the request deadline keeps a margin below them.
var FMCP_READ_UI_TIMEOUTS = {
  GET_NODE_JSON: 120000, GET_IMAGE_BYTES: 60000, GET_SELECTION: 15000, GET_ANNOTATIONS: 60000,
  GET_DEV_RESOURCES: 30000, GET_MEASUREMENTS: 30000, GET_TEXT_SEGMENTS: 30000, GET_PLUGIN_DATA: 30000,
  GET_REACTIONS: 60000,
  // Older requests that load every page (UI timeouts in ui.html): same deadline rule.
  GET_LOCAL_COMPONENTS: 120000, SEARCH_LIBRARY_ASSETS: 120000, GET_DOCUMENT_STRUCTURE: 90000,
  // Deep read of one node (ui.html times it out at 90 s): the deadline starts when the message arrives, not after getNodeByIdAsync.
  GET_NODE_CONTEXT: 90000
};
var FMCP_READ_DEADLINE_MARGIN_MS = 4000;
var FMCP_READ_MIN_BUDGET_MS = 1000;
// Where the REST API can answer instead when the plugin API cannot (optional hint on a stall).
var FMCP_REST_FALLBACKS = {
  getDevResourcesAsync: 'GET /v1/files/:key/dev_resources?node_ids=<ids>',
  getNodeByIdAsync: 'GET /v1/files/:key/nodes?ids=<ids>',
  'exportAsync(JSON_REST_V1)': 'GET /v1/files/:key/nodes?ids=<ids>',
  getBytesAsync: 'GET /v1/files/:key/images (imageRef -> URL)'
};
var FMCP_NETWORK_ERROR_RE = /establish connection|network|offline|timed out|timeout/i;

function fmcpNetworkExtra(api, waitedMs) {
  var extra = { networkStalled: true, api: api, waitedMs: waitedMs };
  if (FMCP_REST_FALLBACKS[api]) extra.restFallback = FMCP_REST_FALLBACKS[api];
  return extra;
}

function fmcpIsNetworkStall(e) {
  return !!(e && e.fmcpExtra && e.fmcpExtra.networkStalled === true);
}

// Races `p` against a budget. `req` (optional) is the read request: its deadline caps the budget.
// On expiry: rejects with a fmcpReadFail carrying {networkStalled, api, waitedMs, restFallback?}.
// A late result of `p` is ignored (the handler is attached, so a late rejection is never unhandled).
// A rejection that looks like a Figma connectivity failure gets the same extra fields (message unchanged).
function fmcpReadBudget(p, ms, api, req) {
  var started = Date.now();
  var budget = ms;
  if (req && typeof req.__fmcpDeadline === 'number') {
    budget = Math.min(ms, Math.max(FMCP_READ_MIN_BUDGET_MS, req.__fmcpDeadline - started));
  } else if (!isFinite(ms)) {
    return Promise.resolve(p); // no fixed budget and no known deadline: do not cut (pre-1.10.2 behaviour)
  }
  return new Promise(function (resolve, reject) {
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      reject(fmcpReadFail('Figma did not answer in time: ' + api + ' did not resolve within ' + budget + ' ms (network stall, or the page is not loaded yet).', fmcpNetworkExtra(api, budget)));
    }, budget);
    Promise.resolve(p).then(function (v) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    }, function (e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (e && typeof e === 'object' && !e.fmcpExtra && FMCP_NETWORK_ERROR_RE.test(String(e.message || ''))) {
        e.fmcpExtra = fmcpNetworkExtra(api, Date.now() - started);
        fmcpRememberExtra(String(e.message || ''), e.fmcpExtra); // older catch blocks send only the text; the reply still gets these fields
      }
      reject(e);
    });
  });
}

// Gives an older (non read-everything) request the deadline of its own UI timeout, minus the safety margin.
// An already stamped request keeps its deadline.
function fmcpStampDeadline(msg) {
  var uiTimeout = msg && FMCP_READ_UI_TIMEOUTS[msg.type];
  if (typeof uiTimeout === 'number' && typeof msg.__fmcpDeadline !== 'number') {
    msg.__fmcpDeadline = Date.now() + uiTimeout - FMCP_READ_DEADLINE_MARGIN_MS;
  }
  return msg;
}

// Budgeted figma.getNodeByIdAsync for every handler (the read handlers pass their request for the deadline).
function fmcpNodeById(id, req) {
  return fmcpReadBudget(figma.getNodeByIdAsync(id), FMCP_READ_BUDGETS.getNode, 'getNodeByIdAsync', req);
}

// Never send more than this through the bridge socket: its payload cap is 100 MiB and exceeding it closes
// the socket (and fails every request pending on it). Measured before sending.
var FMCP_READ_MAX_TRANSFER = 80 * 1024 * 1024;

// UI preferences: an exact whitelist of keys and value types. Tokens (or anything token-like) never pass.
function fmcpPrefValueOk(key, val) {
  if (key === 'advancedOpen') return typeof val === 'boolean';
  if (key === 'host') return typeof val === 'string' && val.length >= 1 && val.length <= 100 && /^[A-Za-z0-9._:\-\[\]]+$/.test(val);
  if (key === 'port') return typeof val === 'number' && isFinite(val) && Math.floor(val) === val && val >= 5454 && val <= 5470;
  return false;
}

function fmcpReadInt(v, def, min, max) {
  var n = Number(v);
  if (v === undefined || v === null || v === '' || isNaN(n)) return def;
  n = Math.floor(n);
  return Math.max(min, Math.min(max, n));
}

function fmcpReadClone(v) { return fmcpClone(v, FMCP_READ_CLONE_START); }

// Counts markers fmcpClone leaves where it had to cut ('[max depth]', '[circular]', {__error}).
function fmcpReadCountCuts(v, st) {
  st = st || { n: 0, visited: 0 };
  if (v === null || v === undefined || st.visited > 200000) return st.n;
  st.visited++;
  if (v === '[max depth]' || v === '[circular]') { st.n++; return st.n; }
  if (typeof v !== 'object') return st.n;
  if (v.__error === true) { st.n++; return st.n; }
  if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) fmcpReadCountCuts(v[i], st); }
  else { for (var k in v) { if (Object.prototype.hasOwnProperty.call(v, k)) fmcpReadCountCuts(v[k], st); } }
  return st.n;
}

function fmcpReadUtf8Length(str) {
  var n = 0;
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

async function fmcpReadGetNode(nodeId, req) {
  if (typeof nodeId !== 'string' || nodeId === '') throw fmcpReadFail('nodeId is required');
  var node = await fmcpNodeById(nodeId, req);
  if (!node) throw fmcpReadFail('Node not found: ' + nodeId, { nodeId: nodeId });
  return node;
}

// The first page.loadAsync of a big page can legitimately take longer than the fixed budget. It gets
// half of the request's remaining time, between the fixed budget and loadPageMax; fmcpReadBudget still caps
// it at the request deadline. Without a known deadline the fixed budget applies.
function fmcpLoadPageBudget(req) {
  var fixed = FMCP_READ_BUDGETS.loadPage;
  if (req && typeof req.__fmcpDeadline === 'number') {
    return Math.max(fixed, Math.min(FMCP_READ_BUDGETS.loadPageMax, Math.floor((req.__fmcpDeadline - Date.now()) / 2)));
  }
  return fixed;
}

// Dynamic-page access: the page that holds a node must be loaded before its
// descendants are read. Returns the page node (or null for the document).
async function fmcpReadLoadPageOf(node, req) {
  var cur = node;
  for (var guard = 0; cur && guard < 200; guard++) {
    var t = fmcpRead(cur, 'type');
    if (t === 'PAGE') {
      if (typeof fmcpRead(cur, 'loadAsync') === 'function') await fmcpReadBudget(cur.loadAsync(), fmcpLoadPageBudget(req), 'page.loadAsync', req);
      return cur;
    }
    if (t === 'DOCUMENT') return null;
    cur = fmcpRead(cur, 'parent');
  }
  return null;
}

// Depth-first walk with a counted cap. visit(node) runs for every visited node
// (root first). Returns {visited, capped, maxNodes}; capped=true means nodes were left unvisited.
function fmcpReadWalk(root, maxNodes, visit) {
  var stack = [root];
  var visited = 0;
  var capped = false;
  while (stack.length > 0) {
    if (visited >= maxNodes) { capped = true; break; }
    var n = stack.pop();
    visited++;
    visit(n);
    var kids = fmcpRead(n, 'children');
    if (kids && kids.length) {
      for (var i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }
  return { visited: visited, capped: capped, maxNodes: maxNodes };
}

function fmcpReadNodeRef(n) {
  return { id: fmcpRead(n, 'id'), name: fmcpRead(n, 'name'), type: fmcpRead(n, 'type') };
}

// ---- GET_NODE_JSON --------------------------------------------------------
async function fmcpGetNodeJson(msg) {
  var node = await fmcpReadGetNode(msg.nodeId, msg);
  if (typeof fmcpRead(node, 'exportAsync') !== 'function') {
    throw fmcpReadFail('Node ' + msg.nodeId + ' (type ' + fmcpRead(node, 'type') + ') cannot be exported (no exportAsync).', { nodeId: msg.nodeId, nodeType: fmcpRead(node, 'type') });
  }
  await fmcpReadLoadPageOf(node, msg);
  var res;
  try {
    res = await fmcpReadBudget(node.exportAsync({ format: 'JSON_REST_V1' }), FMCP_READ_BUDGETS.exportJson, 'exportAsync(JSON_REST_V1)', msg);
  } catch (e) {
    if (fmcpIsNetworkStall(e)) throw e;
    throw fmcpReadFail('JSON_REST_V1 export failed for node ' + msg.nodeId + ': ' + (e && e.message ? e.message : String(e)) + '. This Figma editor or version may not support the JSON_REST_V1 export format.', { nodeId: msg.nodeId, formatSupported: false });
  }
  if (res === null || res === undefined || typeof res !== 'object') {
    throw fmcpReadFail('JSON_REST_V1 export returned ' + (res === null ? 'null' : typeof res) + ' instead of an object for node ' + msg.nodeId + '.', { nodeId: msg.nodeId });
  }
  // As-is: top-level keys of the export (document, components, componentSets, schemaVersion, styles ...).
  var out = {};
  var keys = Object.keys(res);
  for (var i = 0; i < keys.length; i++) out[keys[i]] = res[keys[i]];
  try {
    out.sizeBytes = fmcpReadUtf8Length(JSON.stringify(res));
    if (out.sizeBytes > FMCP_READ_MAX_TRANSFER) {
      // Over the bridge's socket cap: refuse here, before anything is copied towards the UI.
      throw fmcpReadFail('JSON_REST_V1 export of node ' + msg.nodeId + ' is ' + out.sizeBytes + ' bytes, over the ' + FMCP_READ_MAX_TRANSFER + ' byte transfer limit. Not returned.', {
        nodeId: msg.nodeId,
        tooLarge: true,
        sizeBytes: out.sizeBytes,
        limitBytes: FMCP_READ_MAX_TRANSFER,
        hint: 'Read a smaller node (pass children ids one by one) or use REST GET /v1/files/:key/nodes?ids=<id>&depth=<n>.'
      });
    }
  } catch (e2) {
    if (e2 && e2.fmcpExtra && e2.fmcpExtra.tooLarge === true) throw e2;
    out.sizeBytes = null;
    out.sizeBytesError = e2 && e2.message ? e2.message : String(e2);
  }
  if (msg.geometry !== undefined && msg.geometry !== null) {
    // ExportSettingsREST only has `format` (typings 1.143.0): nothing to pass on.
    out.geometryRequested = String(msg.geometry);
    out.geometryApplied = false;
  }
  return out;
}

// ---- GET_IMAGE_BYTES ------------------------------------------------------
function fmcpReadMime(u8) {
  if (!u8 || u8.length < 4) return 'application/octet-stream';
  if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47) return 'image/png';
  if (u8[0] === 0xFF && u8[1] === 0xD8 && u8[2] === 0xFF) return 'image/jpeg';
  if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) return 'image/gif';
  if (u8.length >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 && u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50) return 'image/webp';
  return 'application/octet-stream';
}

async function fmcpGetImageBytes(msg) {
  var hash = typeof msg.imageHash === 'string' && msg.imageHash !== '' ? msg.imageHash : null;
  var extra = {};
  if (!hash) {
    if (typeof msg.nodeId !== 'string' || msg.nodeId === '') throw fmcpReadFail('imageHash or nodeId is required');
    var node = await fmcpReadGetNode(msg.nodeId, msg);
    await fmcpReadLoadPageOf(node, msg);
    var source = msg.paintSource === 'strokes' ? 'strokes' : 'fills';
    var arr = fmcpRead(node, source);
    if (arr === undefined) throw fmcpReadFail('Node ' + msg.nodeId + ' (type ' + fmcpRead(node, 'type') + ') has no ' + source + '.', { nodeId: msg.nodeId });
    if (fmcpIsMixed(arr)) throw fmcpReadFail('Node ' + msg.nodeId + ' has mixed ' + source + ' (different per text range); pass imageHash directly.', { nodeId: msg.nodeId, mixed: true });
    var paints = [];
    for (var i = 0; i < arr.length; i++) {
      var p = arr[i];
      paints.push({
        index: i,
        type: fmcpRead(p, 'type'),
        visible: fmcpRead(p, 'visible') !== false,
        imageHash: fmcpRead(p, 'imageHash') || null,
        videoHash: fmcpRead(p, 'videoHash') || null
      });
    }
    var chosen = null;
    if (msg.paintIndex !== undefined && msg.paintIndex !== null) {
      var pi = Number(msg.paintIndex);
      if (!(pi >= 0 && pi < paints.length) || pi !== Math.floor(pi)) {
        throw fmcpReadFail('paintIndex ' + msg.paintIndex + ' is out of range (node has ' + paints.length + ' ' + source + ').', { nodeId: msg.nodeId, paints: paints });
      }
      chosen = paints[pi];
    } else {
      for (var j = 0; j < paints.length; j++) { if (paints[j].type === 'IMAGE') { chosen = paints[j]; break; } }
      if (!chosen) {
        for (var v = 0; v < paints.length; v++) { if (paints[v].type === 'VIDEO') { chosen = paints[v]; break; } }
      }
    }
    if (!chosen) throw fmcpReadFail('Node ' + msg.nodeId + ' has no IMAGE or VIDEO paint in ' + source + '.', { nodeId: msg.nodeId, paints: paints });
    if (chosen.type === 'VIDEO') {
      throw fmcpReadFail('The paint is a VIDEO fill: Figma exposes no bytes for video (only the videoHash). This is a hard limit of the plugin API.', { nodeId: msg.nodeId, hardLimit: true, videoHash: chosen.videoHash, paints: paints });
    }
    if (chosen.type !== 'IMAGE') throw fmcpReadFail('Paint ' + chosen.index + ' is ' + chosen.type + ', not an image.', { nodeId: msg.nodeId, paints: paints });
    if (!chosen.imageHash) throw fmcpReadFail('IMAGE paint ' + chosen.index + ' has no imageHash.', { nodeId: msg.nodeId, paints: paints });
    hash = chosen.imageHash;
    extra = { nodeId: msg.nodeId, paintSource: source, paintIndex: chosen.index, paints: paints };
  }
  var image = figma.getImageByHash(hash);
  if (!image) throw fmcpReadFail('No image found for hash ' + hash + ' (if this is a video hash: Figma exposes no video bytes).', { imageHash: hash });
  var bytes = await fmcpReadBudget(image.getBytesAsync(), FMCP_READ_BUDGETS.getBytes, 'getBytesAsync', msg);
  var size = null;
  var sizeError = null;
  try { size = await fmcpReadBudget(image.getSizeAsync(), FMCP_READ_BUDGETS.getSize, 'getSizeAsync', msg); } catch (e) { fmcpForgetExtra(e); sizeError = e && e.message ? e.message : String(e); }
  var u8 = bytes && typeof bytes.byteLength === 'number' ? new Uint8Array(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength) : new Uint8Array(0);
  var out = {
    imageHash: hash,
    mime: fmcpReadMime(u8),
    width: size ? size.width : null,
    height: size ? size.height : null,
    sizeBytes: u8.length,
    truncated: false
  };
  if (sizeError) out.sizeError = sizeError;
  for (var k in extra) { if (Object.prototype.hasOwnProperty.call(extra, k)) out[k] = extra[k]; }
  var maxBytes = msg.maxBytes;
  if (maxBytes !== undefined && maxBytes !== null && Number(maxBytes) >= 0 && u8.length > Number(maxBytes)) {
    out.tooLarge = true;
    out.maxBytes = Number(maxBytes);
    throw fmcpReadFail('Image is ' + u8.length + ' bytes, over maxBytes ' + Number(maxBytes) + '. Not returned (never cut silently).', out);
  }
  var base64Bytes = Math.ceil(u8.length / 3) * 4;
  if (base64Bytes > FMCP_READ_MAX_TRANSFER) {
    out.tooLarge = true;
    out.limitBytes = FMCP_READ_MAX_TRANSFER;
    out.base64Bytes = base64Bytes;
    out.hint = 'The image is too large to send through the bridge. Export a scaled-down render of the node instead (figma_capture_screenshot / figma_export_nodes), or fetch it through the REST images endpoint.';
    throw fmcpReadFail('Image is ' + u8.length + ' bytes (' + base64Bytes + ' as base64), over the ' + FMCP_READ_MAX_TRANSFER + ' byte transfer limit. Not returned.', out);
  }
  out.bytes = bytes; // Uint8Array; ui.html base64-encodes it and drops this field
  return out;
}

// ---- GET_SELECTION --------------------------------------------------------
async function fmcpGetSelection(msg) {
  var maxItems = fmcpReadInt(msg.maxItems, 200, 1, 1000);
  var page = figma.currentPage;
  var out = { page: { id: fmcpRead(page, 'id'), name: fmcpRead(page, 'name') } };
  var sel = fmcpRead(page, 'selection');
  if (!sel || typeof sel.length !== 'number') sel = [];
  out.count = sel.length;
  out.maxItems = maxItems;
  out.selectionTruncated = sel.length > maxItems;
  var items = [];
  for (var i = 0; i < sel.length && i < maxItems; i++) {
    var n = sel[i];
    var parents = [];
    var cur = fmcpRead(n, 'parent');
    for (var g = 0; cur && g < 100; g++) {
      var ct = fmcpRead(cur, 'type');
      parents.unshift({ id: fmcpRead(cur, 'id'), name: fmcpRead(cur, 'name'), type: ct });
      if (ct === 'PAGE' || ct === 'DOCUMENT') break;
      cur = fmcpRead(cur, 'parent');
    }
    var w = fmcpRead(n, 'width');
    var h = fmcpRead(n, 'height');
    items.push({
      id: fmcpRead(n, 'id'),
      name: fmcpRead(n, 'name'),
      type: fmcpRead(n, 'type'),
      width: fmcpIsMixed(w) ? 'mixed' : (w === undefined ? null : w),
      height: fmcpIsMixed(h) ? 'mixed' : (h === undefined ? null : h),
      parents: parents,
      path: parents.map(function(p) { return p.name; }).join(' / ')
    });
  }
  out.selection = items;
  try {
    var vp = figma.viewport;
    out.viewport = {
      center: fmcpReadClone(fmcpRead(vp, 'center')),
      zoom: fmcpRead(vp, 'zoom'),
      bounds: fmcpReadClone(fmcpRead(vp, 'bounds'))
    };
  } catch (e) {
    out.viewport = null;
    out.viewportError = e && e.message ? e.message : String(e);
  }
  try {
    var pages = fmcpRead(figma.root, 'children') || [];
    out.pages = [];
    for (var pi = 0; pi < pages.length; pi++) out.pages.push({ id: fmcpRead(pages[pi], 'id'), name: fmcpRead(pages[pi], 'name') });
  } catch (e2) { /* pages are a bonus; never fail the selection read */ }
  return out;
}

// ---- GET_ANNOTATIONS ------------------------------------------------------
async function fmcpReadCategories(req) {
  var map = {};
  var api = figma.annotations;
  if (!api || typeof api.getAnnotationCategoriesAsync !== 'function') return { map: map, error: 'figma.annotations.getAnnotationCategoriesAsync is not available in this editor' };
  try {
    var cats = await fmcpReadBudget(api.getAnnotationCategoriesAsync(), FMCP_READ_BUDGETS.categories, 'getAnnotationCategoriesAsync', req);
    for (var i = 0; i < cats.length; i++) {
      var c = cats[i];
      map[fmcpRead(c, 'id')] = { id: fmcpRead(c, 'id'), name: fmcpRead(c, 'label'), color: fmcpRead(c, 'color'), isPreset: fmcpRead(c, 'isPreset') };
    }
    return { map: map, error: null };
  } catch (e) {
    fmcpForgetExtra(e);
    return { map: map, error: e && e.message ? e.message : String(e) };
  }
}

function fmcpReadCopyAnnotation(a, cats) {
  var o = fmcpReadClone(a);
  if (!o || typeof o !== 'object' || Array.isArray(o)) o = {};
  var names = ['label', 'labelMarkdown', 'categoryId', 'properties'];
  for (var i = 0; i < names.length; i++) {
    var v = fmcpRead(a, names[i]);
    if (v !== undefined) o[names[i]] = fmcpReadClone(v);
  }
  if (typeof o.categoryId === 'string' && o.categoryId !== '') {
    var cat = cats[o.categoryId];
    if (cat) o.category = cat;
    else { o.category = null; o.categoryResolved = false; }
  }
  return o;
}

async function fmcpGetAnnotations(msg) {
  var root = await fmcpReadGetNode(msg.nodeId, msg);
  await fmcpReadLoadPageOf(root, msg);
  var deep = msg.deep === true;
  var maxNodes = fmcpReadInt(msg.maxNodes, FMCP_READ_DEFAULT_MAX_NODES, 1, FMCP_READ_MAX_NODES_LIMIT);
  var catInfo = await fmcpReadCategories(msg);
  var results = [];
  var total = 0;
  var unsupported = 0;
  function visit(n) {
    var anns = fmcpRead(n, 'annotations');
    var isRoot = n === root;
    if (anns === undefined) { unsupported++; if (!isRoot) return; }
    var list = [];
    if (anns && anns.length) {
      for (var i = 0; i < anns.length; i++) list.push(fmcpReadCopyAnnotation(anns[i], catInfo.map));
    }
    total += list.length;
    if (isRoot || list.length > 0) {
      var ref = fmcpReadNodeRef(n);
      ref.supported = anns !== undefined;
      ref.annotationCount = list.length;
      ref.annotations = list;
      results.push(ref);
    }
  }
  var walk;
  if (deep) walk = fmcpReadWalk(root, maxNodes, visit);
  else { visit(root); walk = { visited: 1, capped: false, maxNodes: maxNodes }; }
  var out = {
    nodeId: msg.nodeId,
    deep: deep,
    nodesVisited: walk.visited,
    capped: walk.capped,
    maxNodes: walk.maxNodes,
    unsupportedNodes: unsupported,
    annotationCount: total,
    results: results
  };
  if (catInfo.error) out.categoriesError = catInfo.error;
  return out;
}

// ---- GET_DEV_RESOURCES ----------------------------------------------------
async function fmcpGetDevResources(msg) {
  var node = await fmcpReadGetNode(msg.nodeId, msg);
  if (typeof fmcpRead(node, 'getDevResourcesAsync') !== 'function') {
    throw fmcpReadFail('Node ' + msg.nodeId + ' (type ' + fmcpRead(node, 'type') + ') does not support dev resources (getDevResourcesAsync missing).', { nodeId: msg.nodeId, supported: false });
  }
  await fmcpReadLoadPageOf(node, msg);
  var includeChildren = msg.includeChildren === true;
  var maxItems = fmcpReadInt(msg.maxItems, FMCP_READ_DEFAULT_MAX_ITEMS, 1, 20000);
  var list;
  try {
    list = await fmcpReadBudget(node.getDevResourcesAsync(includeChildren ? { includeChildren: true } : undefined), FMCP_READ_BUDGETS.devResources, 'getDevResourcesAsync', msg);
  } catch (e) {
    if (fmcpIsNetworkStall(e)) { e.fmcpExtra.nodeId = msg.nodeId; throw e; }
    throw fmcpReadFail('getDevResourcesAsync failed for node ' + msg.nodeId + ': ' + (e && e.message ? e.message : String(e)), { nodeId: msg.nodeId });
  }
  list = list || [];
  var items = [];
  for (var i = 0; i < list.length && i < maxItems; i++) {
    var r = list[i];
    var o = fmcpReadClone(r);
    if (!o || typeof o !== 'object' || Array.isArray(o)) o = {};
    var names = ['name', 'url', 'nodeId', 'inheritedNodeId'];
    for (var k = 0; k < names.length; k++) {
      var v = fmcpRead(r, names[k]);
      if (v !== undefined) o[names[k]] = v;
    }
    items.push(o);
  }
  return {
    nodeId: msg.nodeId,
    includeChildren: includeChildren,
    count: list.length,
    returned: items.length,
    capped: list.length > maxItems,
    maxItems: maxItems,
    resources: items
  };
}

// ---- GET_MEASUREMENTS -----------------------------------------------------
function fmcpReadMeasureEnd(e) {
  var n = fmcpRead(e, 'node');
  return { nodeId: n ? fmcpRead(n, 'id') : null, nodeName: n ? fmcpRead(n, 'name') : null, side: fmcpRead(e, 'side') };
}

async function fmcpGetMeasurements(msg) {
  var page;
  if (typeof msg.pageId === 'string' && msg.pageId !== '') {
    page = await fmcpReadGetNode(msg.pageId, msg);
    if (fmcpRead(page, 'type') !== 'PAGE') throw fmcpReadFail('Node ' + msg.pageId + ' is a ' + fmcpRead(page, 'type') + ', not a PAGE.', { pageId: msg.pageId });
  } else {
    page = figma.currentPage;
  }
  if (typeof fmcpRead(page, 'getMeasurements') !== 'function') {
    throw fmcpReadFail('getMeasurements is not available on this page/editor.', { supported: false });
  }
  if (typeof fmcpRead(page, 'loadAsync') === 'function') await fmcpReadBudget(page.loadAsync(), fmcpLoadPageBudget(msg), 'page.loadAsync', msg);
  var maxItems = fmcpReadInt(msg.maxItems, FMCP_READ_DEFAULT_MAX_ITEMS, 1, 20000);
  var list;
  try { list = page.getMeasurements(); } catch (e) {
    throw fmcpReadFail('getMeasurements failed: ' + (e && e.message ? e.message : String(e)), { pageId: fmcpRead(page, 'id') });
  }
  list = list || [];
  var items = [];
  for (var i = 0; i < list.length && i < maxItems; i++) {
    var m = list[i];
    items.push({
      id: fmcpRead(m, 'id'),
      start: fmcpReadMeasureEnd(fmcpRead(m, 'start')),
      end: fmcpReadMeasureEnd(fmcpRead(m, 'end')),
      offset: fmcpReadClone(fmcpRead(m, 'offset')),
      freeText: fmcpRead(m, 'freeText')
    });
  }
  return {
    page: { id: fmcpRead(page, 'id'), name: fmcpRead(page, 'name') },
    count: list.length,
    returned: items.length,
    capped: list.length > maxItems,
    maxItems: maxItems,
    measurements: items
  };
}

// ---- GET_TEXT_SEGMENTS ----------------------------------------------------
// Every field of StyledTextSegment (typings 1.143.0) except characters/start/end.
var FMCP_TEXT_SEGMENT_FIELDS = [
  'fontSize', 'fontName', 'fontWeight', 'fontStyle',
  'textDecoration', 'textDecorationStyle', 'textDecorationOffset', 'textDecorationThickness',
  'textDecorationColor', 'textDecorationSkipInk',
  'textCase', 'lineHeight', 'letterSpacing', 'fills', 'textStyleId', 'fillStyleId',
  'listOptions', 'listSpacing', 'indentation', 'paragraphIndent', 'paragraphSpacing',
  'textWrapStyle', 'hyperlink', 'openTypeFeatures', 'boundVariables', 'textStyleOverrides'
];

async function fmcpGetTextSegments(msg) {
  var node = await fmcpReadGetNode(msg.nodeId, msg);
  if (fmcpRead(node, 'type') !== 'TEXT') {
    throw fmcpReadFail('Node ' + msg.nodeId + ' is ' + fmcpRead(node, 'type') + ', not TEXT.', { nodeId: msg.nodeId, nodeType: fmcpRead(node, 'type') });
  }
  await fmcpReadLoadPageOf(node, msg);
  var requested = Array.isArray(msg.fields) && msg.fields.length > 0 ? msg.fields : FMCP_TEXT_SEGMENT_FIELDS.slice();
  var fields = [];
  var unknownFields = [];
  for (var i = 0; i < requested.length; i++) {
    if (FMCP_TEXT_SEGMENT_FIELDS.indexOf(requested[i]) !== -1) { if (fields.indexOf(requested[i]) === -1) fields.push(requested[i]); }
    else unknownFields.push(String(requested[i]));
  }
  if (fields.length === 0) throw fmcpReadFail('No valid fields requested. Valid fields: ' + FMCP_TEXT_SEGMENT_FIELDS.join(', '), { unknownFields: unknownFields, validFields: FMCP_TEXT_SEGMENT_FIELDS });
  var chars = fmcpRead(node, 'characters');
  var length = typeof chars === 'string' ? chars.length : null;
  var start = msg.start !== undefined && msg.start !== null ? fmcpReadInt(msg.start, 0, 0, 1e9) : undefined;
  var end = msg.end !== undefined && msg.end !== null ? fmcpReadInt(msg.end, 0, 0, 1e9) : undefined;
  // A range past the text must not read as "every field is unreadable": clamp into [0, length] and say so.
  var rangeClamped = null;
  if (length !== null) {
    if (start !== undefined && start > length) { rangeClamped = rangeClamped || {}; rangeClamped.start = { requested: start, used: length }; start = length; }
    if (end !== undefined && end > length) { rangeClamped = rangeClamped || {}; rangeClamped.end = { requested: end, used: length }; end = length; }
  }
  if (start !== undefined && end !== undefined && end < start) {
    throw fmcpReadFail('end (' + end + ') must be >= start (' + start + ').', { nodeId: msg.nodeId, rangeError: true, start: start, end: end, characterCount: length });
  }
  function call(fl) {
    return start !== undefined || end !== undefined
      ? node.getStyledTextSegments(fl, start === undefined ? 0 : start, end === undefined ? length : end)
      : node.getStyledTextSegments(fl);
  }
  var segments;
  var unavailable = {};
  var remaining = fields.slice();
  for (var attempt = 0; attempt < 2; attempt++) {
    try { segments = call(remaining); break; } catch (e) {
      if (attempt === 1) throw fmcpReadFail('getStyledTextSegments failed: ' + (e && e.message ? e.message : String(e)), { nodeId: msg.nodeId, fieldsUnavailable: unavailable });
      // A field this editor cannot read must not hide the others: probe one by one.
      var ok = [];
      for (var f = 0; f < remaining.length; f++) {
        try { call([remaining[f]]); ok.push(remaining[f]); } catch (fe) { unavailable[remaining[f]] = fe && fe.message ? fe.message : String(fe); }
      }
      if (ok.length === 0) throw fmcpReadFail('getStyledTextSegments failed for every field: ' + (e && e.message ? e.message : String(e)), { nodeId: msg.nodeId, fieldsUnavailable: unavailable });
      remaining = ok;
    }
  }
  segments = segments || [];
  var maxSegments = fmcpReadInt(msg.maxSegments, FMCP_READ_DEFAULT_MAX_ITEMS, 1, 50000);
  var out = [];
  for (var s = 0; s < segments.length && s < maxSegments; s++) {
    var seg = segments[s];
    var o = {};
    var names = ['characters', 'start', 'end'].concat(remaining);
    for (var k = 0; k < names.length; k++) {
      var v = fmcpRead(seg, names[k]);
      if (v !== undefined) o[names[k]] = fmcpReadClone(v);
    }
    out.push(o);
  }
  var result = {
    nodeId: msg.nodeId,
    characterCount: length,
    segmentCount: segments.length,
    returned: out.length,
    capped: segments.length > maxSegments,
    maxSegments: maxSegments,
    fields: remaining,
    segments: out
  };
  if (rangeClamped) result.rangeClamped = rangeClamped;
  if (unknownFields.length > 0) result.unknownFields = unknownFields;
  if (Object.keys(unavailable).length > 0) result.fieldsUnavailable = unavailable;
  return result;
}

// ---- GET_PLUGIN_DATA ------------------------------------------------------
function fmcpReadDataGroup(readKeys, readValue, wanted, maxKeys) {
  var all = readKeys();
  var keys = wanted && wanted.length ? wanted.slice() : (all || []).slice();
  var total = keys.length;
  var capped = total > maxKeys;
  if (capped) keys = keys.slice(0, maxKeys);
  var values = {};
  var missing = [];
  for (var i = 0; i < keys.length; i++) {
    var v = readValue(keys[i]);
    values[keys[i]] = v;
    if (wanted && wanted.length && (all || []).indexOf(keys[i]) === -1) missing.push(keys[i]);
  }
  var g = { keys: keys, totalKeys: total, capped: capped, maxKeys: maxKeys, values: values };
  if (wanted && wanted.length) g.missingKeys = missing;
  return g;
}

async function fmcpGetPluginData(msg) {
  var node = await fmcpReadGetNode(msg.nodeId, msg);
  await fmcpReadLoadPageOf(node, msg);
  var maxKeys = fmcpReadInt(msg.maxKeys, 500, 1, 5000);
  var wanted = Array.isArray(msg.keys) ? msg.keys.filter(function(k) { return typeof k === 'string'; }) : null;
  var out = { nodeId: msg.nodeId, nodeType: fmcpRead(node, 'type') };
  if (typeof fmcpRead(node, 'getPluginData') === 'function') {
    out.pluginData = fmcpReadDataGroup(
      function() { return node.getPluginDataKeys(); },
      function(k) { return node.getPluginData(k); },
      wanted, maxKeys
    );
    // Figma scopes this to the id of THIS plugin; other plugins' private data is unreadable by design.
    out.pluginDataScope = 'this plugin id only';
  } else {
    out.pluginData = null;
    out.pluginDataSupported = false;
  }
  var ns = msg.sharedNamespace;
  var namespaces = typeof ns === 'string' && ns !== '' ? [ns] : (Array.isArray(ns) ? ns.filter(function(x) { return typeof x === 'string' && x !== ''; }) : []);
  if (namespaces.length > 0) {
    out.shared = {};
    if (typeof fmcpRead(node, 'getSharedPluginData') !== 'function') {
      out.sharedSupported = false;
    } else {
      for (var i = 0; i < namespaces.length; i++) {
        (function(namespace) {
          out.shared[namespace] = fmcpReadDataGroup(
            function() { return node.getSharedPluginDataKeys(namespace); },
            function(k) { return node.getSharedPluginData(namespace, k); },
            wanted, maxKeys
          );
        })(namespaces[i]);
      }
    }
  }
  return out;
}

// ---- GET_REACTIONS --------------------------------------------------------
function fmcpReadCopyReaction(r) {
  var o = fmcpReadClone(r);
  if (!o || typeof o !== 'object' || Array.isArray(o)) o = {};
  var names = ['trigger', 'action', 'actions'];
  for (var i = 0; i < names.length; i++) {
    if (o[names[i]] === undefined) {
      var v = fmcpRead(r, names[i]);
      if (v !== undefined) o[names[i]] = fmcpReadClone(v);
    }
  }
  return o;
}

async function fmcpGetReactions(msg) {
  var rootId = typeof msg.nodeId === 'string' && msg.nodeId !== '' ? msg.nodeId : msg.pageId;
  var root = await fmcpReadGetNode(rootId, msg);
  var page = await fmcpReadLoadPageOf(root, msg);
  var deep = msg.deep === true;
  var maxNodes = fmcpReadInt(msg.maxNodes, FMCP_READ_DEFAULT_MAX_NODES, 1, FMCP_READ_MAX_NODES_LIMIT);
  var results = [];
  var total = 0;
  var unsupported = 0;
  var cuts = 0;
  function visit(n) {
    var rs = fmcpRead(n, 'reactions');
    var isRoot = n === root;
    if (rs === undefined) { unsupported++; if (!isRoot) return; }
    var list = [];
    if (rs && rs.length) {
      for (var i = 0; i < rs.length; i++) {
        var c = fmcpReadCopyReaction(rs[i]);
        cuts += fmcpReadCountCuts(c);
        list.push(c);
      }
    }
    total += list.length;
    if (isRoot || list.length > 0) {
      var ref = fmcpReadNodeRef(n);
      ref.supported = rs !== undefined;
      ref.reactionCount = list.length;
      ref.reactions = list;
      results.push(ref);
    }
  }
  var walk;
  if (deep) walk = fmcpReadWalk(root, maxNodes, visit);
  else { visit(root); walk = { visited: 1, capped: false, maxNodes: maxNodes }; }
  var out = {
    nodeId: rootId,
    deep: deep,
    nodesVisited: walk.visited,
    capped: walk.capped,
    maxNodes: walk.maxNodes,
    unsupportedNodes: unsupported,
    reactionCount: total,
    clonedCuts: cuts,
    results: results
  };
  var rootIsPage = fmcpRead(root, 'type') === 'PAGE';
  if (rootIsPage || msg.includeFlowStartingPoints === true) {
    var holder = rootIsPage ? root : page;
    if (holder) {
      var fsp = fmcpRead(holder, 'flowStartingPoints');
      out.flowStartingPointsPage = { id: fmcpRead(holder, 'id'), name: fmcpRead(holder, 'name') };
      out.flowStartingPoints = fsp === undefined ? null : fmcpReadClone(fsp);
    } else {
      out.flowStartingPoints = null;
    }
  }
  return out;
}

var FMCP_READ_HANDLERS = {
  GET_NODE_JSON: fmcpGetNodeJson,
  GET_IMAGE_BYTES: fmcpGetImageBytes,
  GET_SELECTION: fmcpGetSelection,
  GET_ANNOTATIONS: fmcpGetAnnotations,
  GET_DEV_RESOURCES: fmcpGetDevResources,
  GET_MEASUREMENTS: fmcpGetMeasurements,
  GET_TEXT_SEGMENTS: fmcpGetTextSegments,
  GET_PLUGIN_DATA: fmcpGetPluginData,
  GET_REACTIONS: fmcpGetReactions
};

// Same envelope as the older handlers: <TYPE>_RESULT with requestId, success and data / error.
async function fmcpRunReadHandler(msg) {
  var resultType = msg.type + '_RESULT';
  try {
    var uiTimeout = FMCP_READ_UI_TIMEOUTS[msg.type];
    if (typeof uiTimeout === 'number') msg.__fmcpDeadline = Date.now() + uiTimeout - FMCP_READ_DEADLINE_MARGIN_MS;
    var data = await FMCP_READ_HANDLERS[msg.type](msg);
    fmcpPost({ type: resultType, requestId: msg.requestId, success: true, data: data });
  } catch (error) {
    var failure = { type: resultType, requestId: msg.requestId, success: false, error: error && error.message ? error.message : String(error) };
    var extra = error && error.fmcpExtra;
    if (extra && typeof extra === 'object') {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k) && k !== 'type' && k !== 'requestId' && k !== 'success' && k !== 'error') failure[k] = extra[k];
      }
    }
    fmcpPost(failure);
  }
}

// Listen for requests from UI (e.g., component data requests, write operations)
figma.ui.onmessage = async (msg) => {
  fmcpStampDeadline(msg); // requests with a known UI timeout carry their deadline from the moment they arrive
  // Token persistence via figma.clientStorage (survives plugin close/reopen)
  if (msg.type === 'SAVE_TOKEN') {
    try {
      await figma.clientStorage.setAsync('figmaRestToken', {
        token: msg.token,
        savedAt: Date.now(),
        expiresAt: msg.expiresAt || 0
      });
      fmcpPost({ type: 'TOKEN_SAVED', success: true });
      console.log('🌉 [F-MCP] Token saved to clientStorage');
    } catch (e) {
      fmcpPost({ type: 'TOKEN_SAVED', success: false, error: String(e) });
    }
    return;
  }
  if (msg.type === 'GET_TOKEN') {
    // Authoritative stored token (another plugin window may have changed it). Goes back to our own UI only.
    var cur = null;
    try { cur = await figma.clientStorage.getAsync('figmaRestToken'); } catch (e) { /* none */ }
    fmcpPost({ type: 'TOKEN_CURRENT', token: cur && cur.token ? cur.token : null, expiresAt: cur && cur.expiresAt ? cur.expiresAt : 0 });
    return;
  }
  if (msg.type === 'DELETE_TOKEN') {
    try {
      await figma.clientStorage.deleteAsync('figmaRestToken');
      fmcpPost({ type: 'TOKEN_DELETED', success: true });
      console.log('🌉 [F-MCP] Token deleted from clientStorage');
    } catch (e) {
      fmcpPost({ type: 'TOKEN_DELETED', success: false });
    }
    return;
  }
  // UI preferences (advanced panel, host, last port) via clientStorage; the iframe's
  // localStorage is not reliable. Never carries a token.
  if (msg.type === 'SAVE_PREF') {
    try {
      var prefKey = msg.key;
      var prefVal = msg.value;
      var okVal = fmcpPrefValueOk(prefKey, prefVal);
      if (okVal) {
        var prefsRaw = (await figma.clientStorage.getAsync('fmcpPrefs')) || {};
        var prefs = {};
        if (prefsRaw && typeof prefsRaw === 'object') {
          for (var pk in prefsRaw) {
            if (Object.prototype.hasOwnProperty.call(prefsRaw, pk) && fmcpPrefValueOk(pk, prefsRaw[pk])) prefs[pk] = prefsRaw[pk];
          }
        }
        prefs[prefKey] = prefVal;
        await figma.clientStorage.setAsync('fmcpPrefs', prefs);
      }
    } catch (e) { /* preferences are best-effort */ }
    return;
  }
  if (msg.type === 'LOAD_PREFS') {
    var loaded = {};
    try {
      var stored = await figma.clientStorage.getAsync('fmcpPrefs');
      if (stored && typeof stored === 'object') {
        // Only whitelisted keys leave storage (an older build may have stored something else).
        for (var lk in stored) {
          if (Object.prototype.hasOwnProperty.call(stored, lk) && fmcpPrefValueOk(lk, stored[lk])) loaded[lk] = stored[lk];
        }
      }
    } catch (e) { /* none */ }
    fmcpPost({ type: 'PREFS_LOADED', prefs: loaded });
    return;
  }
  if (msg.type === 'RESIZE_UI') {
    try {
      var requestedWidth = Number(msg.width);
      var requestedHeight = Number(msg.height);
      var width = Math.max(200, Math.min(520, Math.round(isNaN(requestedWidth) ? 200 : requestedWidth)));
      var height = Math.max(72, Math.min(700, Math.round(isNaN(requestedHeight) ? 96 : requestedHeight)));
      figma.ui.resize(width, height);
    } catch (error) {
      console.warn('🌉 [F-MCP ATezer Bridge] UI resize failed:', error && error.message ? error.message : String(error));
    }
    return;
  }

  function rgbaToHex(color) {
    if (!color || typeof color !== 'object') return null;
    // Number(x) !== undefined her zaman true'ydu — NaN guard'ı çalışmıyordu
    var r = Math.round((isNaN(Number(color.r)) ? 0 : Number(color.r)) * 255);
    var g = Math.round((isNaN(Number(color.g)) ? 0 : Number(color.g)) * 255);
    var b = Math.round((isNaN(Number(color.b)) ? 0 : Number(color.b)) * 255);
    return '#' + [r, g, b].map(function(x) { return x.toString(16).padStart(2, '0'); }).join('');
  }

  function nameToDsComponent(name, description) {
    var raw = (name || '') + (description ? ' ' + description : '');
    raw = raw.replace(/[0-9_\-\s]+/g, ' ').trim().split(/\s+/);
    if (raw.length === 0 || (raw.length === 1 && !raw[0])) return null;
    return raw.map(function(w) { return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(); }).join('');
  }

  function buildLayoutSummary(layout, outputHint) {
    if (!layout || !layout.layoutMode) return null;
    var parts = [];
    var dir = layout.layoutMode === 'HORIZONTAL' ? 'row' : layout.layoutMode === 'VERTICAL' ? 'col' : 'grid';
    var isGrid = layout.layoutMode === 'GRID';
    if (outputHint === 'tailwind') {
      if (isGrid) {
        parts.push('grid');
        if (layout.gridColumnCount != null) parts.push('grid-cols-' + layout.gridColumnCount);
        if (layout.gridRowCount != null) parts.push('grid-rows-' + layout.gridRowCount);
        if (layout.gridColumnGap != null) parts.push('gap-x-' + Math.round(layout.gridColumnGap));
        if (layout.gridRowGap != null) parts.push('gap-y-' + Math.round(layout.gridRowGap));
      } else {
        parts.push('flex' + (dir === 'row' ? '' : '-col'));
        if (layout.itemSpacing != null) parts.push('gap-' + Math.round(layout.itemSpacing));
      }
      var p = layout.paddingLeft || layout.paddingRight || layout.paddingTop || layout.paddingBottom;
      if (p != null) parts.push('p-' + Math.round(p));
    } else if (outputHint === 'react') {
      if (isGrid) {
        parts.push('grid');
        if (layout.gridColumnCount != null) parts.push('gridTemplateColumns repeat(' + layout.gridColumnCount + ', minmax(0, 1fr))');
        if (layout.gridRowCount != null) parts.push('gridTemplateRows repeat(' + layout.gridRowCount + ', minmax(0, 1fr))');
        if (layout.gridColumnGap != null) parts.push('columnGap ' + layout.gridColumnGap);
        if (layout.gridRowGap != null) parts.push('rowGap ' + layout.gridRowGap);
      } else {
        parts.push('flex ' + dir);
        if (layout.itemSpacing != null) parts.push('gap ' + layout.itemSpacing);
      }
      if (layout.paddingLeft != null) parts.push('paddingLeft ' + layout.paddingLeft);
      if (layout.paddingTop != null) parts.push('paddingTop ' + layout.paddingTop);
    } else {
      parts.push(dir === 'grid' ? 'grid' : 'flex ' + dir);
      if (isGrid) {
        if (layout.gridColumnCount != null) parts.push('columns ' + layout.gridColumnCount);
        if (layout.gridRowCount != null) parts.push('rows ' + layout.gridRowCount);
        if (layout.gridColumnGap != null || layout.gridRowGap != null) parts.push('gap ' + (layout.gridColumnGap || 0) + '/' + (layout.gridRowGap || 0));
      } else if (layout.itemSpacing != null) parts.push('gap ' + layout.itemSpacing);
      if (layout.paddingLeft != null || layout.paddingTop != null) parts.push('padding ' + (layout.paddingLeft || 0) + '/' + (layout.paddingTop || 0));
    }
    return parts.join(', ');
  }

  // Resolve variable alias(es) to names (Ana-DS token reference — 2.3)
  async function resolveVariableNames(aliases) {
    if (!aliases) return [];
    var list = Array.isArray(aliases) ? aliases : (aliases.id ? [aliases] : []);
    var names = [];
    for (var i = 0; i < list.length; i++) {
      var alias = list[i];
      if (alias && alias.id) {
        try {
          var v = await figma.variables.getVariableByIdAsync(alias.id);
          if (v && v.name) names.push(v.name);
        } catch (e) { /* skip */ }
      }
    }
    return names;
  }

  // Build node payload for GET_DOCUMENT_STRUCTURE / GET_NODE_CONTEXT (layout, constraints, visual, typography, code-ready, Ana-DS)
  async function buildNodePayload(node, currentDepth, maxDepth, opts) {
    if (currentDepth > maxDepth) return null;
    var budget = opts._budget;
    if (budget) {
      // Deep read: one counter + the request deadline shared by all parallel branches. Once spent, nodes
      // are not opened (a stub keeps their id) and counted in nodesCut. The requested root is always opened.
      budget.visited++;
      if (!budget.reason) {
        if (budget.visited > budget.limit) budget.reason = 'nodeBudget';
        else if (Date.now() > budget.deadline) budget.reason = 'deadline';
      }
      if (budget.reason && currentDepth > 0) {
        budget.nodesCut++;
        var stub = { id: node.id, name: node.name, type: node.type, budgetTruncated: true };
        if (node.children && node.children.length > 0) stub.childCount = node.children.length;
        return stub;
      }
    }
    var verbosity = opts.verbosity || 'summary';
    var includeLayout = opts.includeLayout === true || verbosity === 'full';
    var includeVisual = opts.includeVisual === true || verbosity === 'full';
    var includeTypography = opts.includeTypography === true || verbosity === 'full';
    var includeCodeReady = opts.includeCodeReady !== false && (includeLayout || includeVisual);
    var outputHint = opts.outputHint || null;

    var out = { id: node.id, name: node.name, type: node.type };

    if (verbosity !== 'inventory' && verbosity !== 'summary') {
      if (node.absoluteBoundingBox) out.absoluteBoundingBox = node.absoluteBoundingBox;
      if (node.width !== undefined) out.width = node.width;
      if (node.height !== undefined) out.height = node.height;
      if (node.type === 'TEXT' && node.characters !== undefined) out.characters = node.characters;
    }

    var incompleteReasons = [];
    var mixedFields = []; // fields whose value differs inside the node (figma.mixed)
    if (node.description !== undefined && node.description !== '') out.description = node.description;
    var dsName = nameToDsComponent(node.name, node.description);
    if (dsName) { out.roleHint = dsName; out.dsComponent = dsName; }

    if (node.type === 'INSTANCE' && 'componentProperties' in node && node.componentProperties) {
      var props = node.componentProperties;
      var propNames = Object.keys(props);
      if (propNames.length > 0) {
        out.suggestedProps = {};
        var summaryParts = [];
        for (var i = 0; i < propNames.length; i++) {
          var pn = propNames[i];
          var v = props[pn];
          out.suggestedProps[pn] = v;
          // componentProperties values are {type, value, ...} objects, not primitives.
          var pv = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
          summaryParts.push(pn + '=' + (typeof pv === 'string' ? pv : String(pv)));
        }
        out.variantSummary = summaryParts.join(', ');
      }
    }

    if (includeLayout) {
      if ('constraints' in node && node.constraints) {
        out.constraints = { horizontal: node.constraints.horizontal, vertical: node.constraints.vertical };
      }
      if ('layoutMode' in node && node.layoutMode && node.layoutMode !== 'NONE') {
        var layout = { layoutMode: node.layoutMode };
        if (node.paddingLeft !== undefined) layout.paddingLeft = node.paddingLeft;
        if (node.paddingRight !== undefined) layout.paddingRight = node.paddingRight;
        if (node.paddingTop !== undefined) layout.paddingTop = node.paddingTop;
        if (node.paddingBottom !== undefined) layout.paddingBottom = node.paddingBottom;
        if (node.itemSpacing !== undefined) layout.itemSpacing = node.itemSpacing;
        if (node.primaryAxisAlignItems !== undefined) layout.primaryAxisAlignItems = node.primaryAxisAlignItems;
        if (node.counterAxisAlignItems !== undefined) layout.counterAxisAlignItems = node.counterAxisAlignItems;
        if (node.primaryAxisSizingMode !== undefined) layout.primaryAxisSizingMode = node.primaryAxisSizingMode;
        if (node.counterAxisSizingMode !== undefined) layout.counterAxisSizingMode = node.counterAxisSizingMode;
        if (node.layoutWrap !== undefined) layout.layoutWrap = node.layoutWrap;
        if (node.counterAxisSpacing != null) layout.counterAxisSpacing = node.counterAxisSpacing;
        if (node.layoutMode === 'GRID') {
          if (node.gridRowCount !== undefined) layout.gridRowCount = node.gridRowCount;
          if (node.gridColumnCount !== undefined) layout.gridColumnCount = node.gridColumnCount;
          if (node.gridRowGap !== undefined) layout.gridRowGap = node.gridRowGap;
          if (node.gridColumnGap !== undefined) layout.gridColumnGap = node.gridColumnGap;
        }
        out.layout = layout;
        if (includeCodeReady) out.layoutSummary = buildLayoutSummary(layout, outputHint);
      }
      if ('layoutAlign' in node) out.layoutAlign = node.layoutAlign;
      if ('layoutGrow' in node) out.layoutGrow = node.layoutGrow;
      if ('layoutPositioning' in node) out.layoutPositioning = node.layoutPositioning;
      if ('layoutSizingHorizontal' in node) out.layoutSizingHorizontal = node.layoutSizingHorizontal;
      if ('layoutSizingVertical' in node) out.layoutSizingVertical = node.layoutSizingVertical;
      if (node.minWidth != null) out.minWidth = node.minWidth;
      if (node.maxWidth != null) out.maxWidth = node.maxWidth;
      if (node.minHeight != null) out.minHeight = node.minHeight;
      if (node.maxHeight != null) out.maxHeight = node.maxHeight;
    }

    var isMixed = typeof figma !== 'undefined' && figma.mixed !== undefined ? function(v) { return v === figma.mixed; } : function() { return false; };
    if (includeVisual) {
      var hasImageFill = false;
      if ('fills' in node && node.fills !== undefined && !isMixed(node.fills)) {
        try {
          var fillsCopy = JSON.parse(JSON.stringify(node.fills));
          out.fills = fillsCopy;
          if (Array.isArray(fillsCopy) && fillsCopy.length > 0) {
            var first = fillsCopy[0];
            if (first && first.type === 'SOLID' && first.color) {
              var hex = rgbaToHex(first.color);
              if (hex) { out.colorHex = hex; out.primaryColorHex = hex; }
            }
            for (var f = 0; f < fillsCopy.length; f++) {
              if (fillsCopy[f].type === 'IMAGE' || fillsCopy[f].imageRef) hasImageFill = true;
            }
          }
        } catch (e) { out.fills = []; }
      } else if ('fills' in node && node.fills !== undefined) {
        out.fills = 'mixed';
        mixedFields.push('fills');
        incompleteReasons.push('mixed fills');
      }
      if (hasImageFill) { out.hasImageFill = true; incompleteReasons.push('image fill'); }
      if ('strokes' in node && node.strokes !== undefined && !isMixed(node.strokes)) {
        try { out.strokes = JSON.parse(JSON.stringify(node.strokes)); } catch (e) { out.strokes = []; }
      } else if ('strokes' in node && node.strokes !== undefined) {
        out.strokes = 'mixed';
        mixedFields.push('strokes');
        incompleteReasons.push('mixed stroke');
      }
      if ('effects' in node && node.effects && node.effects.length > 0) {
        try { out.effects = JSON.parse(JSON.stringify(node.effects)); } catch (e) { out.effects = []; }
      }
      if ('opacity' in node && node.opacity !== undefined) out.opacity = node.opacity;
      if ('cornerRadius' in node && node.cornerRadius !== undefined && !isMixed(node.cornerRadius)) out.cornerRadius = node.cornerRadius;
      else if ('cornerRadius' in node && isMixed(node.cornerRadius)) {
        // Mixed = the four corners differ: say so and give the per-corner values.
        out.cornerRadius = 'mixed';
        mixedFields.push('cornerRadius');
        var radii = {};
        var radKeys = ['topLeftRadius', 'topRightRadius', 'bottomRightRadius', 'bottomLeftRadius'];
        for (var rk = 0; rk < radKeys.length; rk++) { if (node[radKeys[rk]] !== undefined) radii[radKeys[rk]] = node[radKeys[rk]]; }
        out.cornerRadii = radii;
      }
      if ('strokeWeight' in node && node.strokeWeight !== undefined && !isMixed(node.strokeWeight)) out.strokeWeight = node.strokeWeight;
      else if ('strokeWeight' in node && isMixed(node.strokeWeight)) {
        out.strokeWeight = 'mixed';
        mixedFields.push('strokeWeight');
        var sw = {};
        var swKeys = ['strokeTopWeight', 'strokeRightWeight', 'strokeBottomWeight', 'strokeLeftWeight'];
        for (var wk = 0; wk < swKeys.length; wk++) { if (node[swKeys[wk]] !== undefined) sw[swKeys[wk]] = node[swKeys[wk]]; }
        out.strokeWeights = sw;
      }
      if ('strokeAlign' in node) out.strokeAlign = node.strokeAlign;
      /* Variable adı çözümlemesi sadece verbosity full'da (büyük dosyada binlerce getVariableByIdAsync timeout'a yol açar) */
      if (verbosity === 'full' && 'boundVariables' in node && node.boundVariables) {
        var bv = node.boundVariables;
        if (bv.fills && (Array.isArray(bv.fills) ? bv.fills.length : (bv.fills && bv.fills.id))) {
          var fillNames = await resolveVariableNames(bv.fills);
          if (fillNames.length) out.fillVariableNames = fillNames;
        }
        if (bv.strokes && (Array.isArray(bv.strokes) ? bv.strokes.length : (bv.strokes && bv.strokes.id))) {
          var strokeNames = await resolveVariableNames(bv.strokes);
          if (strokeNames.length) out.strokeVariableNames = strokeNames;
        }
      }
    }

    if (includeTypography && node.type === 'TEXT') {
      var typoFields = ['fontName', 'fontSize', 'lineHeight', 'textStyleId'];
      for (var tf = 0; tf < typoFields.length; tf++) {
        var tfName = typoFields[tf];
        var tfVal = node[tfName];
        if (tfVal === undefined) {
          if (tfName === 'fontName') incompleteReasons.push('font not loaded');
          continue;
        }
        if (isMixed(tfVal)) {
          // A mixed fontName is not a "font not loaded" problem: the text simply uses several fonts.
          out[tfName] = 'mixed';
          mixedFields.push(tfName);
          if (tfName === 'fontName') incompleteReasons.push('mixed fontName');
        } else if (tfName === 'textStyleId') {
          if (tfVal) out.textStyleId = tfVal;
        } else {
          out[tfName] = tfVal;
        }
      }
      // Opt-in per-range data (textRanges:true): the API's own segments for the mixed fields.
      if (opts.textRanges === true && mixedFields.length > 0 && typeof node.getStyledTextSegments === 'function') {
        try {
          var segFields = ['fontName', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'textStyleId', 'fills', 'textDecoration', 'textCase'];
          var segs = node.getStyledTextSegments(segFields);
          var maxSegs = 100;
          out.textSegments = fmcpClone(segs.slice(0, maxSegs));
          if (segs.length > maxSegs) { out.textSegmentsTruncated = { shown: maxSegs, total: segs.length }; }
        } catch (segErr) {
          incompleteReasons.push('text ranges unavailable: ' + (segErr && segErr.message ? segErr.message : String(segErr)));
        }
      }
    }

    if (incompleteReasons.length > 0) out.incompleteReasons = incompleteReasons;
    if (mixedFields.length > 0) out.mixedFields = mixedFields;

    if (node.children && node.children.length > 0 && currentDepth >= maxDepth) {
      // Depth cap (3, or 20 on a deep read). Default responses carry ONE top-level summary (_depthTruncated);
      // per-node markers only in full verbosity or when the request opts in (truncationMarkers:true).
      if (opts.truncationMarkers === true || verbosity === 'full') {
        out.childCount = node.children.length;
        out.truncatedAtDepth = true;
      } else if (opts._cut) {
        opts._cut.nodes++;
      }
    }
    if (node.children && node.children.length > 0 && currentDepth < maxDepth) {
      var childPayloads = await Promise.all(node.children.map(function(c) { return buildNodePayload(c, currentDepth + 1, maxDepth, opts); }));
      out.children = childPayloads.filter(Boolean);
      if (verbosity === 'summary' || verbosity === 'inventory') out.childCount = node.children.length;
    }
    return out;
  }

  // ============================================================================
  // EXECUTE_CODE - Arbitrary code execution (Power Tool)
  // ============================================================================
  if (msg.type === 'EXECUTE_CODE') {
    var execStartTime = Date.now();
    // In-flight registry: earlier executes that are still running (e.g. timed out
    // but not cancellable) are reported to the caller as _previousStillRunning.
    var execPrevious = fmcpOverlapStart();
    var execKey = ++fmcpInflightSeq;
    var execEntry = { startedAt: execStartTime, timedOut: false };
    fmcpRegisterInflight(execKey, execEntry);
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Executing code, length:', msg.code.length);

      // Use eval with async IIFE wrapper instead of AsyncFunction constructor
      // AsyncFunction is restricted in Figma's plugin sandbox, but eval works
      // See: https://developers.figma.com/docs/plugins/resource-links

      // Wrap user code in an async IIFE that returns a Promise
      // This allows async/await in user code while using eval
      var wrappedCode = "(async function() {\n" + msg.code + "\n})()";

      console.log('🌉 [F-MCP ATezer Bridge] Wrapped code for eval');

      // Execute with timeout (timer handle tutulur; kod zamanında biterse
      // temizlenir — geç reject'in unhandled-rejection gürültüsü engellenir)
      var timeoutMs = msg.timeout || 15000;
      var execTimeoutHandle = null;
      var timeoutPromise = new Promise(function(_, reject) {
        execTimeoutHandle = setTimeout(function() {
          var timeoutErr = new Error('Execution timed out after ' + timeoutMs + 'ms');
          timeoutErr.__fmcpTimeout = true;
          execEntry.timedOut = true;
          reject(timeoutErr);
        }, timeoutMs);
      });

      var codePromise;
      try {
        // eval returns the Promise from the async IIFE
        codePromise = eval(wrappedCode);
      } catch (syntaxError) {
        // Log the actual syntax error message
        var syntaxErrorMsg = syntaxError && syntaxError.message ? syntaxError.message : String(syntaxError);
        console.error('🌉 [F-MCP ATezer Bridge] Syntax error in code:', syntaxErrorMsg);
        delete fmcpInflight[execKey];
        if (execTimeoutHandle) { clearTimeout(execTimeoutHandle); execTimeoutHandle = null; }
        var syntaxResp = {
          type: 'EXECUTE_CODE_RESULT',
          requestId: msg.requestId,
          success: false,
          error: 'Syntax error: ' + syntaxErrorMsg
        };
        var syntaxCtx = fmcpFileContext();
        if (syntaxCtx) syntaxResp.fileContext = syntaxCtx;
        fmcpAttachPrevious(syntaxResp, execPrevious);
        fmcpPost(syntaxResp);
        return;
      }

      // Registry cleanup + late-completion log. Also attaches a handler so a
      // rejection after a timeout is never an unhandled rejection.
      codePromise.then(function() {
        execEntry.finishedAt = Date.now();
        delete fmcpInflight[execKey];
        if (execEntry.timedOut) console.warn('🌉 [F-MCP ATezer Bridge] Timed-out execute finished late after ' + (Date.now() - execStartTime) + 'ms (its side effects were applied after the timeout response)');
      }, function(lateErr) {
        execEntry.finishedAt = Date.now();
        delete fmcpInflight[execKey];
        if (execEntry.timedOut) console.warn('🌉 [F-MCP ATezer Bridge] Timed-out execute failed late after ' + (Date.now() - execStartTime) + 'ms: ' + (lateErr && lateErr.message ? lateErr.message : String(lateErr)));
      });

      var result = await Promise.race([
        codePromise,
        timeoutPromise
      ]);
      if (execTimeoutHandle) { clearTimeout(execTimeoutHandle); execTimeoutHandle = null; }

      console.log('🌉 [F-MCP ATezer Bridge] Code executed successfully, result type:', typeof result);

      // Analyze result for potential silent failures
      var resultAnalysis = {
        type: typeof result,
        isNull: result === null,
        isUndefined: result === undefined,
        isEmpty: false,
        warning: null
      };

      // Check for empty results that might indicate a failed search/operation
      if (Array.isArray(result)) {
        resultAnalysis.isEmpty = result.length === 0;
        if (resultAnalysis.isEmpty) {
          resultAnalysis.warning = 'Code returned an empty array. If you were searching for nodes, none were found.';
        }
      } else if (result !== null && typeof result === 'object') {
        var keys = Object.keys(result);
        resultAnalysis.isEmpty = keys.length === 0;
        if (resultAnalysis.isEmpty) {
          resultAnalysis.warning = 'Code returned an empty object. The operation may not have found what it was looking for.';
        }
        // Check for common "found nothing" patterns
        if (result.length === 0 || result.count === 0 || result.foundCount === 0 || (result.nodes && result.nodes.length === 0)) {
          resultAnalysis.warning = 'Code returned a result indicating nothing was found (count/length is 0).';
        }
      } else if (result === null) {
        resultAnalysis.warning = 'Code returned null. The requested node or resource may not exist.';
      } else if (result === undefined) {
        resultAnalysis.warning = 'Code returned undefined. Make sure your code has a return statement.';
      }

      if (resultAnalysis.warning) {
        console.warn('🌉 [F-MCP ATezer Bridge] ⚠️ Result warning:', resultAnalysis.warning);
      }

      // Safe serialize (top-level fmcpSafeSerialize) to prevent silent JSON.stringify failures
      var safeResult;
      try {
        safeResult = fmcpSafeSerialize(result);
        JSON.stringify(safeResult); // validate it actually stringifies
      } catch (serErr) {
        safeResult = { __serializationError: true, message: 'Result could not be serialized: ' + (serErr.message || String(serErr)), resultType: typeof result };
      }

      // v1.9.6: Post-execute scan — oluşturulan node'larda unbound tespit
      var postScan = null;
      try {
        postScan = await postExecuteScan(result);
        if (postScan && postScan.violationCount > 0) {
          console.warn('🌉 [F-MCP v1.9.6] Post-execute scan: ' + postScan.violationCount + ' unbound node detected');
        }
      } catch (psErr) {
        console.warn('🌉 [F-MCP v1.9.6] Post-execute scan failed:', psErr && psErr.message ? psErr.message : String(psErr));
      }

      var okResp = {
        type: 'EXECUTE_CODE_RESULT',
        requestId: msg.requestId,
        success: true,
        result: safeResult,
        resultAnalysis: resultAnalysis,
        executionMs: Date.now() - execStartTime,
        fileContext: {
          fileName: figma.root.name,
          fileKey: figma.fileKey || null
        },
        _postExecuteScan: postScan // v1.9.6: BLOCKING signal source for server
      };
      fmcpAttachPrevious(okResp, execPrevious);
      fmcpPost(okResp);

    } catch (error) {
      // Kod hiç başlatılamadıysa (ör. msg.code yok) kayıt asılı kalmasın
      if (!codePromise) delete fmcpInflight[execKey];
      // Kod hata ile bittiğinde de bekleyen timeout timer'ı temizle
      if (typeof execTimeoutHandle !== 'undefined' && execTimeoutHandle) {
        clearTimeout(execTimeoutHandle);
        execTimeoutHandle = null;
      }
      // Extract error message explicitly - don't rely on console.error serialization
      var errorName = error && error.name ? error.name : 'Error';
      var errorMsg = error && error.message ? error.message : String(error);
      var errorStack = error && error.stack ? error.stack : '';

      // Log error details as strings so they show up properly in Puppeteer
      console.error('🌉 [F-MCP ATezer Bridge] Code execution error: [' + errorName + '] ' + errorMsg);
      if (errorStack) {
        console.error('🌉 [F-MCP ATezer Bridge] Stack:', errorStack);
      }

      var errResp = {
        type: 'EXECUTE_CODE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorName + ': ' + errorMsg
      };
      if (error && error.__fmcpTimeout === true) {
        // Same error text as before; extra fields only. The code keeps running:
        // the sandbox offers no way to cancel it.
        errResp.timedOut = true;
        errResp.stillRunning = true;
        errResp.startedAt = execStartTime;
        errResp.timeoutMs = timeoutMs;
      } else {
        if (errorStack) errResp.stack = String(errorStack).slice(0, 2048);
        var userLoc = fmcpParseUserLine(errorStack);
        if (userLoc) { errResp.line = userLoc.line; errResp.column = userLoc.column; }
      }
      var errCtx = fmcpFileContext();
      if (errCtx) errResp.fileContext = errCtx;
      fmcpAttachPrevious(errResp, execPrevious);
      fmcpPost(errResp);
    }
  }

  // ============================================================================
  // UPDATE_VARIABLE - Update a variable's value in a specific mode
  // ============================================================================
  else if (msg.type === 'UPDATE_VARIABLE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Updating variable:', msg.variableId);

      var variable = await figma.variables.getVariableByIdAsync(msg.variableId);
      if (!variable) {
        throw new Error('Variable not found: ' + msg.variableId);
      }

      // Convert value based on variable type
      var value = msg.value;

      // Check if value is a variable alias (string starting with "VariableID:")
      if (typeof value === 'string' && value.startsWith('VariableID:')) {
        // Convert to VARIABLE_ALIAS format
        value = {
          type: 'VARIABLE_ALIAS',
          id: value
        };
        console.log('🌉 [F-MCP ATezer Bridge] Converting to variable alias:', value.id);
      } else if (variable.resolvedType === 'COLOR' && typeof value === 'string') {
        // Convert hex string to Figma color
        value = hexToFigmaRGB(value);
      }

      // Set the value for the specified mode
      variable.setValueForMode(msg.modeId, value);

      console.log('🌉 [F-MCP ATezer Bridge] Variable updated successfully');

      fmcpPost({
        type: 'UPDATE_VARIABLE_RESULT',
        requestId: msg.requestId,
        success: true,
        variable: serializeVariable(variable)
      });

    } catch (error) {
      console.error('🌉 [F-MCP ATezer Bridge] Update variable error:', error);
      fmcpPost({
        type: 'UPDATE_VARIABLE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: error.message || String(error)
      });
    }
  }

  // ============================================================================
  // CREATE_VARIABLE - Create a new variable in a collection
  // ============================================================================
  else if (msg.type === 'CREATE_VARIABLE') {
    var cvVariable = null;
    var cvRolledBack = false;
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Creating variable:', msg.name);

      // Get the collection
      var collection = await figma.variables.getVariableCollectionByIdAsync(msg.collectionId);
      if (!collection) {
        throw new Error('Collection not found: ' + msg.collectionId);
      }

      // ---- Validate EVERYTHING before creating, so a bad request leaves no half-made variable
      // Scopes — validate mutual exclusion
      var scopeArr = null;
      if (msg.scopes) {
        scopeArr = msg.scopes;
        if (!Array.isArray(scopeArr)) {
          throw new Error('Invalid scopes: expected an array of scope names');
        }
        var scopeConflict = fmcpScopeConflict(scopeArr);
        if (scopeConflict) {
          throw new Error('Scope conflict: ALL_FILLS cannot be combined with ' + scopeConflict + '. Use ALL_FILLS alone or use specific fill scopes (FRAME_FILL, SHAPE_FILL, TEXT_FILL, etc.).');
        }
      }

      // Values — modeIds must belong to the collection, hex colors must parse
      var cvValues = [];
      if (msg.valuesByMode) {
        var validModeIds = null;
        if (Array.isArray(collection.modes)) {
          validModeIds = collection.modes.map(function(m) { return m.modeId; });
        }
        for (var modeId in msg.valuesByMode) {
          if (validModeIds && validModeIds.indexOf(modeId) === -1) {
            throw new Error('Invalid modeId "' + modeId + '" for collection "' + collection.name + '". Valid modeIds: ' + validModeIds.join(', '));
          }
          var value = msg.valuesByMode[modeId];
          // Convert hex colors (throws on malformed hex)
          if (msg.resolvedType === 'COLOR' && typeof value === 'string') {
            value = hexToFigmaRGB(value);
          }
          cvValues.push({ modeId: modeId, value: value });
        }
      }

      // Create the variable; from here on any failure removes it again
      var variable = figma.variables.createVariable(msg.name, collection, msg.resolvedType);
      cvVariable = variable;

      for (var vi = 0; vi < cvValues.length; vi++) {
        variable.setValueForMode(cvValues[vi].modeId, cvValues[vi].value);
      }

      // Set description if provided
      if (msg.description) {
        variable.description = msg.description;
      }

      if (scopeArr) {
        variable.scopes = scopeArr;
      }

      console.log('🌉 [F-MCP ATezer Bridge] Variable created:', variable.id);

      fmcpPost({
        type: 'CREATE_VARIABLE_RESULT',
        requestId: msg.requestId,
        success: true,
        variable: serializeVariable(variable)
      });

    } catch (error) {
      console.error('🌉 [F-MCP ATezer Bridge] Create variable error:', error);
      // Roll back a half-made variable (created, then failed while setting values/scopes)
      if (cvVariable) {
        try { cvVariable.remove(); cvRolledBack = true; } catch (rmError) {
          console.warn('🌉 [F-MCP ATezer Bridge] Could not remove half-made variable:', rmError && rmError.message ? rmError.message : String(rmError));
        }
      }
      var cvErrResp = {
        type: 'CREATE_VARIABLE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: error.message || String(error)
      };
      if (cvRolledBack) cvErrResp.variableRemoved = true;
      fmcpPost(cvErrResp);
    }
  }

  // ============================================================================
  // CREATE_VARIABLE_COLLECTION - Create a new variable collection
  // ============================================================================
  else if (msg.type === 'CREATE_VARIABLE_COLLECTION') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Creating collection:', msg.name);

      // Create the collection
      var collection = figma.variables.createVariableCollection(msg.name);

      // Rename the default mode if a name is provided
      if (msg.initialModeName && collection.modes.length > 0) {
        collection.renameMode(collection.modes[0].modeId, msg.initialModeName);
      }

      // Add additional modes if provided
      if (msg.additionalModes && msg.additionalModes.length > 0) {
        for (var i = 0; i < msg.additionalModes.length; i++) {
          collection.addMode(msg.additionalModes[i]);
        }
      }

      console.log('🌉 [F-MCP ATezer Bridge] Collection created:', collection.id);

      fmcpPost({
        type: 'CREATE_VARIABLE_COLLECTION_RESULT',
        requestId: msg.requestId,
        success: true,
        collection: serializeCollection(collection)
      });

    } catch (error) {
      console.error('🌉 [F-MCP ATezer Bridge] Create collection error:', error);
      fmcpPost({
        type: 'CREATE_VARIABLE_COLLECTION_RESULT',
        requestId: msg.requestId,
        success: false,
        error: error.message || String(error)
      });
    }
  }

  // ============================================================================
  // DELETE_VARIABLE - Delete a variable
  // ============================================================================
  else if (msg.type === 'DELETE_VARIABLE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Deleting variable:', msg.variableId);

      var variable = await figma.variables.getVariableByIdAsync(msg.variableId);
      if (!variable) {
        throw new Error('Variable not found: ' + msg.variableId);
      }

      var deletedInfo = {
        id: variable.id,
        name: variable.name
      };

      variable.remove();

      console.log('🌉 [F-MCP ATezer Bridge] Variable deleted');

      fmcpPost({
        type: 'DELETE_VARIABLE_RESULT',
        requestId: msg.requestId,
        success: true,
        deleted: deletedInfo
      });

    } catch (error) {
      console.error('🌉 [F-MCP ATezer Bridge] Delete variable error:', error);
      fmcpPost({
        type: 'DELETE_VARIABLE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: error.message || String(error)
      });
    }
  }

  // ============================================================================
  // DELETE_VARIABLE_COLLECTION - Delete a variable collection
  // ============================================================================
  else if (msg.type === 'DELETE_VARIABLE_COLLECTION') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Deleting collection:', msg.collectionId);

      var collection = await figma.variables.getVariableCollectionByIdAsync(msg.collectionId);
      if (!collection) {
        throw new Error('Collection not found: ' + msg.collectionId);
      }

      var deletedInfo = {
        id: collection.id,
        name: collection.name,
        variableCount: collection.variableIds.length
      };

      collection.remove();

      console.log('🌉 [F-MCP ATezer Bridge] Collection deleted');

      fmcpPost({
        type: 'DELETE_VARIABLE_COLLECTION_RESULT',
        requestId: msg.requestId,
        success: true,
        deleted: deletedInfo
      });

    } catch (error) {
      console.error('🌉 [F-MCP ATezer Bridge] Delete collection error:', error);
      fmcpPost({
        type: 'DELETE_VARIABLE_COLLECTION_RESULT',
        requestId: msg.requestId,
        success: false,
        error: error.message || String(error)
      });
    }
  }

  // ============================================================================
  // RENAME_VARIABLE - Rename a variable
  // ============================================================================
  else if (msg.type === 'RENAME_VARIABLE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Renaming variable:', msg.variableId, 'to', msg.newName);

      var variable = await figma.variables.getVariableByIdAsync(msg.variableId);
      if (!variable) {
        throw new Error('Variable not found: ' + msg.variableId);
      }

      var oldName = variable.name;
      variable.name = msg.newName;

      console.log('🌉 [F-MCP ATezer Bridge] Variable renamed from "' + oldName + '" to "' + msg.newName + '"');

      fmcpPost({
        type: 'RENAME_VARIABLE_RESULT',
        requestId: msg.requestId,
        success: true,
        variable: serializeVariable(variable),
        oldName: oldName
      });

    } catch (error) {
      console.error('🌉 [F-MCP ATezer Bridge] Rename variable error:', error);
      fmcpPost({
        type: 'RENAME_VARIABLE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: error.message || String(error)
      });
    }
  }

  // ============================================================================
  // ADD_MODE - Add a mode to a variable collection
  // ============================================================================
  else if (msg.type === 'ADD_MODE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Adding mode to collection:', msg.collectionId);

      var collection = await figma.variables.getVariableCollectionByIdAsync(msg.collectionId);
      if (!collection) {
        throw new Error('Collection not found: ' + msg.collectionId);
      }

      // Add the mode (returns the new mode ID)
      var newModeId = collection.addMode(msg.modeName);

      console.log('🌉 [F-MCP ATezer Bridge] Mode "' + msg.modeName + '" added with ID:', newModeId);

      fmcpPost({
        type: 'ADD_MODE_RESULT',
        requestId: msg.requestId,
        success: true,
        collection: serializeCollection(collection),
        newMode: {
          modeId: newModeId,
          name: msg.modeName
        }
      });

    } catch (error) {
      console.error('🌉 [F-MCP ATezer Bridge] Add mode error:', error);
      fmcpPost({
        type: 'ADD_MODE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: error.message || String(error)
      });
    }
  }

  // ============================================================================
  // RENAME_MODE - Rename a mode in a variable collection
  // ============================================================================
  else if (msg.type === 'RENAME_MODE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Renaming mode:', msg.modeId, 'in collection:', msg.collectionId);

      var collection = await figma.variables.getVariableCollectionByIdAsync(msg.collectionId);
      if (!collection) {
        throw new Error('Collection not found: ' + msg.collectionId);
      }

      // Find the current mode name
      var currentMode = collection.modes.find(function(m) { return m.modeId === msg.modeId; });
      if (!currentMode) {
        throw new Error('Mode not found: ' + msg.modeId);
      }

      var oldName = currentMode.name;
      collection.renameMode(msg.modeId, msg.newName);

      console.log('🌉 [F-MCP ATezer Bridge] Mode renamed from "' + oldName + '" to "' + msg.newName + '"');

      fmcpPost({
        type: 'RENAME_MODE_RESULT',
        requestId: msg.requestId,
        success: true,
        collection: serializeCollection(collection),
        oldName: oldName
      });

    } catch (error) {
      console.error('🌉 [F-MCP ATezer Bridge] Rename mode error:', error);
      fmcpPost({
        type: 'RENAME_MODE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: error.message || String(error)
      });
    }
  }

  // ============================================================================
  // REFRESH_VARIABLES - Re-fetch and send all variables data
  // ============================================================================
  else if (msg.type === 'REFRESH_VARIABLES') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Refreshing variables data...');

      if (!figma.variables || typeof figma.variables.getLocalVariablesAsync !== 'function') {
        fmcpPost({
          type: 'REFRESH_VARIABLES_RESULT',
          requestId: msg.requestId,
          success: true,
          data: { success: true, timestamp: Date.now(), fileKey: figma.fileKey || null, variables: [], variableCollections: [] }
        });
        return;
      }

      var variables = await figma.variables.getLocalVariablesAsync();
      var collections = await figma.variables.getLocalVariableCollectionsAsync();

      var variablesData = {
        success: true,
        timestamp: Date.now(),
        fileKey: figma.fileKey || null,
        variables: variables.map(serializeVariable),
        variableCollections: collections.map(serializeCollection)
      };

      // Update the UI's cached data
      fmcpPost({
        type: 'VARIABLES_DATA',
        data: variablesData
      });

      // Also send as a response to the request
      fmcpPost({
        type: 'REFRESH_VARIABLES_RESULT',
        requestId: msg.requestId,
        success: true,
        data: variablesData
      });

      console.log('🌉 [F-MCP ATezer Bridge] Variables refreshed:', variables.length, 'variables in', collections.length, 'collections');

    } catch (error) {
      console.error('🌉 [F-MCP ATezer Bridge] Refresh variables error:', error);
      fmcpPost({
        type: 'REFRESH_VARIABLES_RESULT',
        requestId: msg.requestId,
        success: false,
        error: error.message || String(error)
      });
    }
  }

  // ============================================================================
  // GET_COMPONENT - Existing read operation
  // ============================================================================
  else if (msg.type === 'GET_COMPONENT') {
    try {
      console.log(`🌉 [F-MCP ATezer Bridge] Fetching component: ${msg.nodeId}`);

      const node = await fmcpNodeById(msg.nodeId);

      if (!node) {
        throw new Error(`Node not found: ${msg.nodeId}`);
      }

      if (node.type !== 'COMPONENT' && node.type !== 'COMPONENT_SET' && node.type !== 'INSTANCE') {
        throw new Error(`Node is not a component. Type: ${node.type}`);
      }

      // Detect if this is a variant (COMPONENT inside a COMPONENT_SET)
      // Note: Can't use optional chaining (?.) - Figma plugin sandbox doesn't support it
      const isVariant = node.type === 'COMPONENT' && node.parent && node.parent.type === 'COMPONENT_SET';

      // Extract component data including description fields and annotations
      const componentData = {
        success: true,
        timestamp: Date.now(),
        nodeId: msg.nodeId,
        component: {
          id: node.id,
          name: node.name,
          type: node.type,
          // Variants CAN have their own description
          description: node.description || null,
          descriptionMarkdown: node.descriptionMarkdown || null,
          visible: node.visible,
          locked: node.locked,
          // Dev Mode annotations
          annotations: node.annotations || [],
          // Flag to indicate if this is a variant
          isVariant: isVariant,
          // For component sets and non-variant components only (variants cannot access this)
          componentPropertyDefinitions: (node.type === 'COMPONENT_SET' || (node.type === 'COMPONENT' && !isVariant))
            ? node.componentPropertyDefinitions
            : undefined,
          // Get children info (include text content for TEXT nodes)
          children: node.children ? node.children.map(child => {
            var c = { id: child.id, name: child.name, type: child.type };
            if (child.type === 'TEXT' && child.characters !== undefined) c.characters = child.characters;
            return c;
          }) : undefined
        }
      };

      console.log(`🌉 [F-MCP ATezer Bridge] Component data ready. Has description: ${!!componentData.component.description}, annotations: ${componentData.component.annotations.length}`);

      // Send to UI
      fmcpPost({
        type: 'COMPONENT_DATA',
        requestId: msg.requestId, // Echo back the request ID
        data: componentData
      });

    } catch (error) {
      console.error(`🌉 [F-MCP ATezer Bridge] Error fetching component:`, error);
      fmcpPost({
        type: 'COMPONENT_ERROR',
        requestId: msg.requestId,
        error: error.message || String(error)
      });
    }
  }

  // ============================================================================
  // GET_LOCAL_COMPONENTS - Get all local components for design system manifest
  // ============================================================================
  else if (msg.type === 'GET_LOCAL_COMPONENTS') {
    try {
      // Default true: avoid full-doc scan (timeout on large files). Only scan all pages when explicitly false.
      var currentPageOnly = msg.currentPageOnly !== false;
      var limit = msg.limit != null ? Math.max(0, parseInt(msg.limit, 10) || 0) : 0;
      console.log('🌉 [F-MCP ATezer Bridge] Fetching local components (currentPageOnly:', currentPageOnly, ', limit:', limit || 'none', ')...');

      // Find all component sets and standalone components in the file
      var components = [];
      var componentSets = [];
      var hitLimit = false;

      // Helper to extract component data
      // MAX_PROPERTIES iki extract fonksiyonunun ortak sınırı — burada (ortak
      // scope'ta) tanımlı olmalı; iç fonksiyonda tanımlıyken extractComponentData
      // ReferenceError fırlatıyordu ve component envanteri komple çöküyordu.
      var MAX_PROPERTIES = 100;
      // name/type/defaultValue as before; variantOptions, preferredValues, boundVariables, description only when present.
      function describePropertyDef(propName, propDef) {
        var d = { name: propName, type: propDef.type, defaultValue: propDef.defaultValue };
        if (Array.isArray(propDef.variantOptions)) d.variantOptions = propDef.variantOptions.slice();
        if (Array.isArray(propDef.preferredValues) && propDef.preferredValues.length > 0) d.preferredValues = fmcpClone(propDef.preferredValues);
        var pbv = fmcpRead(propDef, 'boundVariables');
        if (pbv && Object.keys(pbv).length > 0) d.boundVariables = fmcpClone(pbv);
        if (propDef.description) d.description = propDef.description;
        var pslot = fmcpRead(propDef, 'slotSettings');
        if (pslot && typeof pslot === 'object') d.slotSettings = fmcpClone(pslot);
        return d;
      }
      function extractComponentData(node, isPartOfSet) {
        var data = {
          key: node.key,
          nodeId: node.id,
          name: node.name,
          type: node.type,
          description: node.description || null,
          width: node.width,
          height: node.height
        };

        // Get property definitions for non-variant components (capped at MAX_PROPERTIES)
        if (!isPartOfSet && node.componentPropertyDefinitions) {
          data.properties = [];
          var propDefs = node.componentPropertyDefinitions;
          var propDefKeys = Object.keys(propDefs);
          if (propDefKeys.length > MAX_PROPERTIES) {
            data._propertiesTruncated = true;
            data._totalPropertyCount = propDefKeys.length;
            propDefKeys = propDefKeys.slice(0, MAX_PROPERTIES);
          }
          for (var pi = 0; pi < propDefKeys.length; pi++) {
            var propName = propDefKeys[pi];
            data.properties.push(describePropertyDef(propName, propDefs[propName]));
          }
        }

        return data;
      }

      // Helper to extract component set data with all variants
      var MAX_VARIANTS = 50;
      function extractComponentSetData(node) {
        var variantAxes = {};
        var variants = [];
        var totalChildCount = node.children ? node.children.length : 0;

        // Parse variant properties from children names (capped at MAX_VARIANTS to prevent bridge timeout)
        var processChildren = (totalChildCount <= MAX_VARIANTS) ? node.children : (node.children ? node.children.slice(0, MAX_VARIANTS) : []);
        if (processChildren) {
          processChildren.forEach(function(child) {
            if (child.type === 'COMPONENT') {
              // Parse variant name (e.g., "Size=md, State=default")
              var variantProps = {};
              // Prefer the API's own variantProperties (name splitting breaks on values containing ',' or '=').
              var apiVp = null;
              try { apiVp = child.variantProperties; } catch (vpErr) { apiVp = null; }
              function trackAxis(key, value) {
                variantProps[key] = value;
                // Track all values for each axis
                if (!variantAxes[key]) {
                  variantAxes[key] = [];
                }
                if (variantAxes[key].indexOf(value) === -1) {
                  variantAxes[key].push(value);
                }
              }
              if (apiVp && typeof apiVp === 'object') {
                Object.keys(apiVp).forEach(function(k) { trackAxis(k, String(apiVp[k])); });
              } else {
                var parts = child.name.split(',').map(function(p) { return p.trim(); });
                parts.forEach(function(part) {
                  var kv = part.split('=');
                  if (kv.length === 2) trackAxis(kv[0].trim(), kv[1].trim());
                });
              }

              variants.push({
                key: child.key,
                nodeId: child.id,
                name: child.name,
                description: child.description || null,
                variantProperties: variantProps,
                width: child.width,
                height: child.height
              });
            }
          });
        }

        // Convert variantAxes object to array format. The variants list is capped, but the axes are
        // not: VARIANT property definitions carry every option, so they win over the capped child scan.
        var axes = [];
        var axesFromDefs = false;
        var defsForAxes = node.componentPropertyDefinitions;
        if (defsForAxes) {
          Object.keys(defsForAxes).forEach(function(dn) {
            var dd = defsForAxes[dn];
            if (dd && dd.type === 'VARIANT' && Array.isArray(dd.variantOptions)) {
              axes.push({ name: dn, values: dd.variantOptions.slice() });
              axesFromDefs = true;
            }
          });
        }
        if (!axesFromDefs) {
          for (var axisName in variantAxes) {
            if (variantAxes.hasOwnProperty(axisName)) {
              axes.push({
                name: axisName,
                values: variantAxes[axisName]
              });
            }
          }
        }

        var propList = [];
        var propsTruncated = false;
        var totalPropCount = 0;
        if (node.componentPropertyDefinitions) {
          var allPropKeys = Object.keys(node.componentPropertyDefinitions);
          totalPropCount = allPropKeys.length;
          propsTruncated = allPropKeys.length > MAX_PROPERTIES;
          var propKeys = allPropKeys.length <= MAX_PROPERTIES ? allPropKeys : allPropKeys.slice(0, MAX_PROPERTIES);
          propList = propKeys.map(function(propName) {
            return describePropertyDef(propName, node.componentPropertyDefinitions[propName]);
          });
        }

        var setResult = {
          key: node.key,
          nodeId: node.id,
          name: node.name,
          type: 'COMPONENT_SET',
          description: node.description || null,
          variantAxes: axes,
          variants: variants,
          defaultVariant: variants.length > 0 ? variants[0] : null,
          properties: propList,
          _totalVariantCount: totalChildCount,
          _truncated: totalChildCount > MAX_VARIANTS,
          _axesComplete: axesFromDefs || totalChildCount <= MAX_VARIANTS,
          _propertiesTruncated: propsTruncated
        };
        if (propsTruncated) setResult._totalPropertyCount = totalPropCount;
        return setResult;
      }

      // Use findAllWithCriteria (async-friendly, no sync tree walk) — works in dynamic-page
      async function processNodeList(nodes) {
        for (var i = 0; i < nodes.length && !hitLimit; i++) {
          if (limit > 0 && components.length + componentSets.length >= limit) {
            hitLimit = true;
            break;
          }
          var node = nodes[i];
          if (!node) continue;
          if (node.loadAsync) await node.loadAsync();
          if (node.type === 'COMPONENT_SET') {
            componentSets.push(extractComponentSetData(node));
          } else if (node.type === 'COMPONENT') {
            if (!node.parent || node.parent.type !== 'COMPONENT_SET') {
              components.push(extractComponentData(node, false));
            }
          }
        }
      }

      if (currentPageOnly) {
        var page = figma.currentPage;
        if (page) {
          await (page.loadAsync && fmcpReadBudget(page.loadAsync(), FMCP_READ_BUDGETS.loadPage, 'page.loadAsync'));
          var nodes = page.findAllWithCriteria ? page.findAllWithCriteria({ types: ['COMPONENT', 'COMPONENT_SET'] }) : [];
          await processNodeList(nodes);
        }
      } else {
        console.log('🌉 [F-MCP ATezer Bridge] Loading all pages...');
        await fmcpReadBudget(figma.loadAllPagesAsync(), FMCP_READ_BUDGETS.loadAllPages, 'loadAllPagesAsync', fmcpStampDeadline(msg));
        console.log('🌉 [F-MCP ATezer Bridge] All pages loaded, searching for components...');
        var pages = figma.root.children;
        for (var p = 0; p < pages.length && !hitLimit; p++) {
          var pg = pages[p];
          if (pg && pg.loadAsync) await pg.loadAsync();
          var pageNodes = pg && pg.findAllWithCriteria ? pg.findAllWithCriteria({ types: ['COMPONENT', 'COMPONENT_SET'] }) : [];
          await processNodeList(pageNodes);
        }
      }

      console.log('🌉 [F-MCP ATezer Bridge] Found ' + components.length + ' components and ' + componentSets.length + ' component sets');

      fmcpPost({
        type: 'GET_LOCAL_COMPONENTS_RESULT',
        requestId: msg.requestId,
        success: true,
        data: {
          components: components,
          componentSets: componentSets,
          totalComponents: components.length,
          totalComponentSets: componentSets.length,
          currentPageOnly: currentPageOnly,
          truncatedByLimit: hitLimit && limit > 0,
          fileName: figma.root.name,
          fileKey: figma.fileKey || null,
          timestamp: Date.now()
        }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Get local components error:', errorMsg);
      fmcpPost({
        type: 'GET_LOCAL_COMPONENTS_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // SEARCH_LIBRARY_ASSETS — enabled library variables + file components (query filter)
  // ============================================================================
  else if (msg.type === 'SEARCH_LIBRARY_ASSETS') {
    try {
      var q = (msg.query || '').toLowerCase().trim();
      var assetTypes = msg.assetTypes && msg.assetTypes.length ? msg.assetTypes : ['variables', 'components'];
      var limit = Math.min(Math.max(parseInt(msg.limit, 10) || 25, 1), 80);
      var currentPageOnly = msg.currentPageOnly !== false;
      var out = {
        success: true,
        query: msg.query || '',
        variables: [],
        components: [],
        componentSets: [],
        librariesScanned: [],
        notes: []
      };

      if (assetTypes.indexOf('variables') >= 0 && figma.teamLibrary && typeof figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync === 'function') {
        try {
          var cols = await fmcpReadBudget(figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync(), FMCP_READ_BUDGETS.teamLibrary, 'teamLibrary.getAvailableLibraryVariableCollectionsAsync');
          var varsTruncated = false;
          for (var ci = 0; ci < cols.length && out.variables.length < limit; ci++) {
            var col = cols[ci];
            out.librariesScanned.push({ kind: 'variableCollection', name: col.name || '', key: col.key || '' });
            var libVars = await fmcpReadBudget(figma.teamLibrary.getVariablesInLibraryCollectionAsync(col.key), FMCP_READ_BUDGETS.teamLibrary, 'teamLibrary.getVariablesInLibraryCollectionAsync');
            for (var vi = 0; vi < libVars.length; vi++) {
              var lv = libVars[vi];
              var nm = (lv.name || '').toLowerCase();
              if (!q || nm.indexOf(q) >= 0) {
                if (out.variables.length >= limit) { varsTruncated = true; break; }
                out.variables.push({
                  name: lv.name,
                  key: lv.key,
                  resolvedType: lv.resolvedType,
                  libraryCollectionKey: col.key,
                  libraryCollectionName: col.name
                });
              }
            }
          }
        } catch (ve) {
          fmcpForgetExtra(ve);
          out.variableLibraryError = ve && ve.message ? ve.message : String(ve);
        }
        // Additive honesty fields: the 80-result cap is ours, not Figma's.
        if (out.variables.length >= limit) {
          var unscannedCols = (typeof cols !== 'undefined' && cols ? cols.length : 0) - out.librariesScanned.length;
          if (varsTruncated || unscannedCols > 0) {
            out.variablesTruncated = true;
            out.variablesLimit = limit;
            if (unscannedCols > 0) out.unscannedVariableCollections = unscannedCols;
          }
        }
      } else if (assetTypes.indexOf('variables') >= 0) {
        out.notes.push('Library variables skipped: teamLibrary API unavailable or permission missing (manifest permissions: teamlibrary).');
      }

      if (assetTypes.indexOf('components') >= 0) {
        var components = [];
        var componentSets = [];
        var libraryComponents = [];  // v1.8.0+: discovered from existing instances
        var seenLibKeys = {};         // dedupe library component/set keys
        var hitLimit = false;

        function extractComponentData(node, fromSet) {
          return {
            id: node.id,
            name: node.name,
            key: node.key,
            description: node.description || null,
            fromLibraryComponentSet: !!fromSet
          };
        }
        function extractComponentSetData(node) {
          return {
            id: node.id,
            name: node.name,
            key: node.key,
            description: node.description || null,
            variantCount: node.children ? node.children.length : 0
          };
        }

        // v1.8.0: Library components discovered from INSTANCE nodes via mainComponent.key.
        // The Figma Plugin API does not expose a list-library-components endpoint,
        // so we walk existing instances in the file and collect their library keys.
        // This finds Ana-DS/DS components that have been used at least once in the file.
        var skippedInstances = 0;
        var libraryComponentsTruncated = false;
        async function extractFromInstance(inst) {
          if (libraryComponents.length >= limit) return;
          try {
            // dynamic-page'de senkron mainComponent getter'ı THROW eder ve ||
            // fallback'e hiç ulaşılamaz — önce async denenmeli.
            var mc = inst.getMainComponentAsync ? await inst.getMainComponentAsync() : inst.mainComponent;
            if (!mc) return;
            var isSet = mc.parent && mc.parent.type === 'COMPONENT_SET';
            var node = isSet ? mc.parent : mc;
            var key = node.key;
            if (!key || seenLibKeys[key]) return;
            // Filter: prefer remote (library) components — local file components are already
            // captured by the local-component scan below.
            var isRemote = !!node.remote;
            if (!isRemote) return;
            var nname = (node.name || '').toLowerCase();
            var ndesc = (node.description || '').toLowerCase();
            var match = !q || nname.indexOf(q) >= 0 || ndesc.indexOf(q) >= 0;
            if (!match) return;
            seenLibKeys[key] = true;
            libraryComponents.push({
              name: node.name,
              key: key,
              description: node.description || null,
              type: isSet ? 'COMPONENT_SET' : 'COMPONENT',
              variantCount: isSet && node.children ? node.children.length : null,
              libraryName: (node.documentationLinks && node.documentationLinks[0]) || null,
              source: 'instance-discovery',
              sampleInstanceId: inst.id,
              sampleVariantName: isSet ? mc.name : null
            });
          } catch (e) {
            // Some library components may not be importable — counted, not silent
            skippedInstances++;
          }
        }

        async function processNodeList(nodes) {
          for (var i = 0; i < nodes.length && !hitLimit; i++) {
            if (components.length + componentSets.length >= limit) {
              hitLimit = true;
              break;
            }
            var node = nodes[i];
            if (!node) continue;
            if (node.loadAsync) await node.loadAsync();
            var nname = (node.name || '').toLowerCase();
            var ndesc = (node.description || '').toLowerCase();
            var match = !q || nname.indexOf(q) >= 0 || ndesc.indexOf(q) >= 0;
            if (node.type === 'COMPONENT_SET') {
              if (match) componentSets.push(extractComponentSetData(node));
            } else if (node.type === 'COMPONENT') {
              if (!node.parent || node.parent.type !== 'COMPONENT_SET') {
                if (match) components.push(extractComponentData(node, false));
              }
            }
          }
        }

        async function scanInstancesOnPage(page) {
          if (!page || !page.findAllWithCriteria) return;
          var instances = page.findAllWithCriteria({ types: ['INSTANCE'] }) || [];
          for (var i = 0; i < instances.length; i++) {
            if (libraryComponents.length >= limit) { libraryComponentsTruncated = true; break; } // instances left unscanned
            await extractFromInstance(instances[i]);
          }
        }

        if (currentPageOnly) {
          var page = figma.currentPage;
          if (page) {
            if (page.loadAsync) await page.loadAsync();
            var pn = page.findAllWithCriteria ? page.findAllWithCriteria({ types: ['COMPONENT', 'COMPONENT_SET'] }) : [];
            await processNodeList(pn);
            // v1.8.0: also scan instances on current page for library component keys
            await scanInstancesOnPage(page);
          }
        } else {
          await fmcpReadBudget(figma.loadAllPagesAsync(), FMCP_READ_BUDGETS.loadAllPages, 'loadAllPagesAsync', fmcpStampDeadline(msg));
          var pages = figma.root.children;
          for (var p = 0; p < pages.length && !hitLimit; p++) {
            var pg = pages[p];
            if (pg && pg.loadAsync) await pg.loadAsync();
            var pageNodes = pg && pg.findAllWithCriteria ? pg.findAllWithCriteria({ types: ['COMPONENT', 'COMPONENT_SET'] }) : [];
            await processNodeList(pageNodes);
            // v1.8.0: scan instances across all pages
            await scanInstancesOnPage(pg);
          }
        }
        out.components = components;
        out.componentSets = componentSets;
        out.libraryComponents = libraryComponents;  // v1.8.0+
        out.truncatedByLimit = hitLimit;
        out.currentPageOnly = currentPageOnly;
        if (skippedInstances > 0) out.skippedInstances = skippedInstances;
        if (libraryComponentsTruncated) out.libraryComponentsTruncated = true;
        if (libraryComponents.length > 0) {
          out.notes.push('libraryComponents: discovered ' + libraryComponents.length + ' remote library component(s) via existing instance scan. Use these keys with figma_instantiate_component.');
        } else if (assetTypes.indexOf('components') >= 0) {
          out.notes.push('No library components found via instance scan. Either no DS instances exist in this file yet, or all instances are local.');
          // v1.9.8+ REST fallback hint: if library file-key is known, enumerate via REST API
          out._restFallbackHint = {
            reason: 'instance_scan_empty',
            suggestedAction: 'Use figma_rest_api to enumerate library components directly',
            endpoint: '/v1/files/<LIBRARY_FILE_KEY>/components',
            note: 'Replace <LIBRARY_FILE_KEY> with the actual library file-key from active.md. REST requires FIGMA_REST_TOKEN env var.'
          };
          out.notes.push('REST fallback: if you know the library file-key, call figma_rest_api with endpoint="/v1/files/<KEY>/components" to enumerate directly. See _restFallbackHint.');
        }
        out.notes.push('Components are from the current file (local + published keys via component.key).');
      }

      fmcpPost({
        type: 'SEARCH_LIBRARY_ASSETS_RESULT',
        requestId: msg.requestId,
        success: true,
        data: out
      });
    } catch (error) {
      var emsg = error && error.message ? error.message : String(error);
      fmcpPost({
        type: 'SEARCH_LIBRARY_ASSETS_RESULT',
        requestId: msg.requestId,
        success: false,
        error: emsg
      });
    }
  }

  // ============================================================================
  // GET_CODE_CONNECT_HINTS — documentationLinks + component keys (not full Code Connect file map)
  // ============================================================================
  else if (msg.type === 'GET_CODE_CONNECT_HINTS') {
    try {
      var ids = msg.nodeIds && msg.nodeIds.length ? msg.nodeIds : [];
      var scanPage = msg.scanCurrentPage === true;
      var maxNodes = Math.min(parseInt(msg.maxNodes, 10) || 40, 120);
      var nodes = [];

      async function pushNodeEntry(n) {
        if (!n) return;
        if (n.loadAsync) await n.loadAsync();
        var entry = { nodeId: n.id, name: n.name, type: n.type };
        if (n.type === 'COMPONENT' || n.type === 'COMPONENT_SET') {
          entry.componentKey = n.key;
        }
        if ('description' in n && n.description) entry.description = n.description;
        if ('documentationLinks' in n && n.documentationLinks && n.documentationLinks.length) {
          entry.documentationLinks = n.documentationLinks.map(function (link) {
            return { uri: link.uri, type: link.type };
          });
        }
        nodes.push(entry);
      }

      if (ids.length > 0) {
        for (var ii = 0; ii < ids.length && nodes.length < maxNodes; ii++) {
          var node = await fmcpNodeById(ids[ii]);
          await pushNodeEntry(node);
        }
      } else if (scanPage) {
        var cur = figma.currentPage;
        if (cur && cur.loadAsync) await cur.loadAsync();
        var found = cur && cur.findAllWithCriteria
          ? cur.findAllWithCriteria({ types: ['COMPONENT', 'COMPONENT_SET', 'INSTANCE'] })
          : [];
        for (var fi = 0; fi < found.length && nodes.length < maxNodes; fi++) {
          await pushNodeEntry(found[fi]);
        }
      } else {
        throw new Error('Provide nodeIds array or set scanCurrentPage=true');
      }

      fmcpPost({
        type: 'GET_CODE_CONNECT_HINTS_RESULT',
        requestId: msg.requestId,
        success: true,
        data: {
          nodes: nodes,
          note: 'Full Code Connect source paths live in repo figma.config / CLI; use Figma official MCP for native get_code_connect_map when needed.'
        }
      });
    } catch (error2) {
      var emsg2 = error2 && error2.message ? error2.message : String(error2);
      fmcpPost({
        type: 'GET_CODE_CONNECT_HINTS_RESULT',
        requestId: msg.requestId,
        success: false,
        error: emsg2
      });
    }
  }

  // ============================================================================
  // INSTANTIATE_COMPONENT - Create a component instance with overrides
  // ============================================================================
  else if (msg.type === 'INSTANTIATE_COMPONENT') {
    var component = null;
    var instance = null;
    var instSkipped = [];
    var instAmbiguous = [];
    var instVariantFallback = false;
    var instParentMissing = false;
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Instantiating component:', msg.componentKey || msg.nodeId);

      // Try published library first (by key), then fall back to local component (by nodeId)
      if (msg.componentKey) {
        try {
          component = await fmcpReadBudget(figma.importComponentByKeyAsync(msg.componentKey), FMCP_READ_BUDGETS.importByKey, 'importComponentByKeyAsync');
        } catch (importError) {
          fmcpForgetExtra(importError);
          console.log('🌉 [F-MCP ATezer Bridge] Not a published component, trying local...');
        }
      }

      // Fall back to local component by nodeId
      if (!component && msg.nodeId) {
        var node = await fmcpNodeById(msg.nodeId);
        if (node) {
          if (node.type === 'COMPONENT') {
            component = node;
          } else if (node.type === 'COMPONENT_SET') {
            // For component sets, find the right variant or use default
            if (msg.variant && node.children && node.children.length > 0) {
              // Build variant name from properties (e.g., "Type=Simple, State=Default")
              var variantParts = [];
              for (var prop in msg.variant) {
                if (msg.variant.hasOwnProperty(prop)) {
                  variantParts.push(prop + '=' + msg.variant[prop]);
                }
              }
              var targetVariantName = variantParts.join(', ');
              console.log('🌉 [F-MCP ATezer Bridge] Looking for variant:', targetVariantName);

              // Find matching variant
              for (var i = 0; i < node.children.length; i++) {
                var child = node.children[i];
                if (child.type === 'COMPONENT' && child.name === targetVariantName) {
                  component = child;
                  console.log('🌉 [F-MCP ATezer Bridge] Found exact variant match');
                  break;
                }
              }

              // If no exact match, try partial match
              if (!component) {
                for (var i = 0; i < node.children.length; i++) {
                  var child = node.children[i];
                  if (child.type === 'COMPONENT') {
                    var matches = true;
                    for (var prop in msg.variant) {
                      if (msg.variant.hasOwnProperty(prop)) {
                        var expected = prop + '=' + msg.variant[prop];
                        if (child.name.indexOf(expected) === -1) {
                          matches = false;
                          break;
                        }
                      }
                    }
                    if (matches) {
                      component = child;
                      console.log('🌉 [F-MCP ATezer Bridge] Found partial variant match:', child.name);
                      break;
                    }
                  }
                }
              }
            }

            // Default to first variant if no match
            if (!component && node.children && node.children.length > 0) {
              component = node.children[0];
              if (msg.variant && Object.keys(msg.variant).length > 0) instVariantFallback = true;
              console.log('🌉 [F-MCP ATezer Bridge] Using default variant:', component.name);
            }
          }
        }
      }

      if (!component) {
        // Build detailed error message with actionable guidance
        var errorParts = ['Component not found.'];

        if (msg.componentKey) {
          errorParts.push('Published component key "' + msg.componentKey + '" could not be imported - it may have been unpublished or deleted from the library.');
        }

        if (msg.nodeId) {
          errorParts.push('Local nodeId "' + msg.nodeId + '" does not exist in this file - nodeIds are session-specific and may be stale.');
        }

        if (!msg.componentKey && !msg.nodeId) {
          errorParts.push('No componentKey or nodeId was provided.');
        }

        errorParts.push('SUGGESTION: Use figma_search_components to get current component identifiers before instantiating.');

        throw new Error(errorParts.join(' '));
      }

      // Create the instance
      instance = component.createInstance();

      // Apply position if specified
      if (msg.position) {
        instance.x = msg.position.x || 0;
        instance.y = msg.position.y || 0;
      }

      // Apply size override if specified
      if (msg.size) {
        instance.resize(msg.size.width, msg.size.height);
      }

      // Apply property overrides (same '#suffix' name matching as SET_INSTANCE_PROPERTIES)
      if (msg.overrides) {
        var instProps = {};
        try { instProps = instance.componentProperties || {}; } catch (cpError) { instProps = {}; }
        var instPropKeys = Object.keys(instProps);
        for (var propName in msg.overrides) {
          if (msg.overrides.hasOwnProperty(propName)) {
            var instResolved = fmcpResolveInstanceProp(instProps, propName);
            var instKey = instResolved.key;
            // componentProperties unreadable/empty: keep the old behaviour (try the raw name)
            if (instKey === null && instPropKeys.length === 0) instKey = propName;
            if (instKey === null) {
              console.warn('🌉 [F-MCP ATezer Bridge] Property not found:', propName, '- Available:', instPropKeys.join(', '));
              instSkipped.push({ kind: 'override', name: propName, reason: 'property not found', available: instPropKeys });
              continue;
            }
            if (instResolved.matches.length > 1) {
              instAmbiguous.push({ name: propName, used: instKey, matches: instResolved.matches });
            }
            try {
              var instOverride = {};
              instOverride[instKey] = msg.overrides[propName];
              instance.setProperties(instOverride);
            } catch (propError) {
              console.warn('🌉 [F-MCP ATezer Bridge] Could not set property ' + propName + ':', propError.message);
              instSkipped.push({ kind: 'override', name: propName, key: instKey, reason: 'setProperties failed: ' + (propError && propError.message ? propError.message : String(propError)) });
            }
          }
        }
      }

      // Apply variant selection if specified
      if (msg.variant) {
        try {
          instance.setProperties(msg.variant);
          instVariantFallback = false; // the requested variant was applied after all
        } catch (variantError) {
          console.warn('🌉 [F-MCP ATezer Bridge] Could not set variant:', variantError.message);
          instSkipped.push({ kind: 'variant', name: 'variant', reason: 'setProperties failed: ' + (variantError && variantError.message ? variantError.message : String(variantError)) });
        }
      }

      // Append to parent if specified
      if (msg.parentId) {
        var parent = await fmcpNodeById(msg.parentId);
        if (parent && 'appendChild' in parent) {
          parent.appendChild(instance);
        } else {
          instParentMissing = true;
          console.warn('🌉 [F-MCP ATezer Bridge] Parent not found or cannot hold children, instance left on current page root:', msg.parentId);
        }
      }

      console.log('🌉 [F-MCP ATezer Bridge] Component instantiated:', instance.id);

      var instResult = {
        id: instance.id,
        name: instance.name,
        x: instance.x,
        y: instance.y,
        width: instance.width,
        height: instance.height
      };
      // Honest results: additive optional fields; success semantics unchanged
      if (instSkipped.length > 0) instResult.skipped = instSkipped;
      if (instAmbiguous.length > 0) instResult.ambiguous = instAmbiguous;
      if (instVariantFallback) instResult.variantFallback = true;
      if (instParentMissing) instResult.parentMissing = true;

      fmcpPost({
        type: 'INSTANTIATE_COMPONENT_RESULT',
        requestId: msg.requestId,
        success: true,
        instance: instResult
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Instantiate component error:', errorMsg);
      // Do not leave an orphan instance on the canvas when a later step failed
      var instOrphanRemoved = false;
      if (instance) {
        try { instance.remove(); instOrphanRemoved = true; } catch (rmError) {
          console.warn('🌉 [F-MCP ATezer Bridge] Could not remove orphan instance:', rmError && rmError.message ? rmError.message : String(rmError));
        }
      }
      var instErrResp = {
        type: 'INSTANTIATE_COMPONENT_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      };
      if (instOrphanRemoved) instErrResp.orphanRemoved = true;
      fmcpPost(instErrResp);
    }
  }

  // ============================================================================
  // SET_NODE_DESCRIPTION - Set description on component/style
  // ============================================================================
  else if (msg.type === 'SET_NODE_DESCRIPTION') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Setting description on node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      // Check if node supports description
      if (!('description' in node)) {
        throw new Error('Node type ' + node.type + ' does not support description');
      }

      // Set description (and markdown if supported)
      node.description = msg.description || '';
      if (msg.descriptionMarkdown && 'descriptionMarkdown' in node) {
        node.descriptionMarkdown = msg.descriptionMarkdown;
      }

      console.log('🌉 [F-MCP ATezer Bridge] Description set successfully');

      fmcpPost({
        type: 'SET_NODE_DESCRIPTION_RESULT',
        requestId: msg.requestId,
        success: true,
        node: { id: node.id, name: node.name, description: node.description }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Set description error:', errorMsg);
      fmcpPost({
        type: 'SET_NODE_DESCRIPTION_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // ADD_COMPONENT_PROPERTY - Add property to component
  // ============================================================================
  else if (msg.type === 'ADD_COMPONENT_PROPERTY') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Adding component property:', msg.propertyName, 'type:', msg.propertyType);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (node.type !== 'COMPONENT' && node.type !== 'COMPONENT_SET') {
        throw new Error('Node must be a COMPONENT or COMPONENT_SET. Got: ' + node.type);
      }

      // Check if it's a variant (can't add properties to variants)
      if (node.type === 'COMPONENT' && node.parent && node.parent.type === 'COMPONENT_SET') {
        throw new Error('Cannot add properties to variant components. Add to the parent COMPONENT_SET instead.');
      }

      // Build options if preferredValues provided
      var options = undefined;
      if (msg.preferredValues) {
        options = { preferredValues: msg.preferredValues };
      }

      // Use msg.propertyType (not msg.type which is the message type 'ADD_COMPONENT_PROPERTY')
      var propertyNameWithId = node.addComponentProperty(msg.propertyName, msg.propertyType, msg.defaultValue, options);

      console.log('🌉 [F-MCP ATezer Bridge] Property added:', propertyNameWithId);

      fmcpPost({
        type: 'ADD_COMPONENT_PROPERTY_RESULT',
        requestId: msg.requestId,
        success: true,
        propertyName: propertyNameWithId
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Add component property error:', errorMsg);
      fmcpPost({
        type: 'ADD_COMPONENT_PROPERTY_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // EDIT_COMPONENT_PROPERTY - Edit existing component property
  // ============================================================================
  else if (msg.type === 'EDIT_COMPONENT_PROPERTY') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Editing component property:', msg.propertyName);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (node.type !== 'COMPONENT' && node.type !== 'COMPONENT_SET') {
        throw new Error('Node must be a COMPONENT or COMPONENT_SET. Got: ' + node.type);
      }

      var propertyNameWithId = node.editComponentProperty(msg.propertyName, msg.newValue);

      console.log('🌉 [F-MCP ATezer Bridge] Property edited:', propertyNameWithId);

      fmcpPost({
        type: 'EDIT_COMPONENT_PROPERTY_RESULT',
        requestId: msg.requestId,
        success: true,
        propertyName: propertyNameWithId
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Edit component property error:', errorMsg);
      fmcpPost({
        type: 'EDIT_COMPONENT_PROPERTY_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // DELETE_COMPONENT_PROPERTY - Delete a component property
  // ============================================================================
  else if (msg.type === 'DELETE_COMPONENT_PROPERTY') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Deleting component property:', msg.propertyName);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (node.type !== 'COMPONENT' && node.type !== 'COMPONENT_SET') {
        throw new Error('Node must be a COMPONENT or COMPONENT_SET. Got: ' + node.type);
      }

      node.deleteComponentProperty(msg.propertyName);

      console.log('🌉 [F-MCP ATezer Bridge] Property deleted');

      fmcpPost({
        type: 'DELETE_COMPONENT_PROPERTY_RESULT',
        requestId: msg.requestId,
        success: true
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Delete component property error:', errorMsg);
      fmcpPost({
        type: 'DELETE_COMPONENT_PROPERTY_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // RESIZE_NODE - Resize any node
  // ============================================================================
  else if (msg.type === 'RESIZE_NODE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Resizing node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (!('resize' in node)) {
        throw new Error('Node type ' + node.type + ' does not support resize');
      }

      if (msg.withConstraints) {
        node.resize(msg.width, msg.height);
      } else {
        node.resizeWithoutConstraints(msg.width, msg.height);
      }

      console.log('🌉 [F-MCP ATezer Bridge] Node resized to:', msg.width, 'x', msg.height);

      fmcpPost({
        type: 'RESIZE_NODE_RESULT',
        requestId: msg.requestId,
        success: true,
        node: { id: node.id, name: node.name, width: node.width, height: node.height }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Resize node error:', errorMsg);
      fmcpPost({
        type: 'RESIZE_NODE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // MOVE_NODE - Move/position a node
  // ============================================================================
  else if (msg.type === 'MOVE_NODE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Moving node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (!('x' in node)) {
        throw new Error('Node type ' + node.type + ' does not support positioning');
      }

      node.x = msg.x;
      node.y = msg.y;

      console.log('🌉 [F-MCP ATezer Bridge] Node moved to:', msg.x, ',', msg.y);

      fmcpPost({
        type: 'MOVE_NODE_RESULT',
        requestId: msg.requestId,
        success: true,
        node: { id: node.id, name: node.name, x: node.x, y: node.y }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Move node error:', errorMsg);
      fmcpPost({
        type: 'MOVE_NODE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // SET_NODE_FILLS - Set fills (colors) on a node
  // ============================================================================
  else if (msg.type === 'SET_NODE_FILLS') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Setting fills on node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (!('fills' in node)) {
        throw new Error('Node type ' + node.type + ' does not support fills');
      }

      // Process fills - convert hex colors if needed
      var processedFills = msg.fills.map(function(fill) {
        if (fill.type === 'SOLID' && typeof fill.color === 'string') {
          // Convert hex to RGB
          var rgb = hexToFigmaRGB(fill.color);
          return {
            type: 'SOLID',
            color: { r: rgb.r, g: rgb.g, b: rgb.b },
            opacity: rgb.a !== undefined ? rgb.a : (fill.opacity !== undefined ? fill.opacity : 1)
          };
        }
        return fill;
      });

      node.fills = processedFills;

      console.log('🌉 [F-MCP ATezer Bridge] Fills set successfully');

      fmcpPost({
        type: 'SET_NODE_FILLS_RESULT',
        requestId: msg.requestId,
        success: true,
        node: { id: node.id, name: node.name }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Set fills error:', errorMsg);
      fmcpPost({
        type: 'SET_NODE_FILLS_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // SET_NODE_STROKES - Set strokes on a node
  // ============================================================================
  else if (msg.type === 'SET_NODE_STROKES') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Setting strokes on node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (!('strokes' in node)) {
        throw new Error('Node type ' + node.type + ' does not support strokes');
      }

      // Process strokes - convert hex colors if needed
      var processedStrokes = msg.strokes.map(function(stroke) {
        if (stroke.type === 'SOLID' && typeof stroke.color === 'string') {
          var rgb = hexToFigmaRGB(stroke.color);
          return {
            type: 'SOLID',
            color: { r: rgb.r, g: rgb.g, b: rgb.b },
            opacity: rgb.a !== undefined ? rgb.a : (stroke.opacity !== undefined ? stroke.opacity : 1)
          };
        }
        return stroke;
      });

      node.strokes = processedStrokes;

      if (msg.strokeWeight !== undefined) {
        node.strokeWeight = msg.strokeWeight;
      }

      console.log('🌉 [F-MCP ATezer Bridge] Strokes set successfully');

      fmcpPost({
        type: 'SET_NODE_STROKES_RESULT',
        requestId: msg.requestId,
        success: true,
        node: { id: node.id, name: node.name }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Set strokes error:', errorMsg);
      fmcpPost({
        type: 'SET_NODE_STROKES_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // SET_NODE_OPACITY - Set opacity on a node
  // ============================================================================
  else if (msg.type === 'SET_NODE_OPACITY') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Setting opacity on node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (!('opacity' in node)) {
        throw new Error('Node type ' + node.type + ' does not support opacity');
      }

      node.opacity = Math.max(0, Math.min(1, msg.opacity));

      console.log('🌉 [F-MCP ATezer Bridge] Opacity set to:', node.opacity);

      fmcpPost({
        type: 'SET_NODE_OPACITY_RESULT',
        requestId: msg.requestId,
        success: true,
        node: { id: node.id, name: node.name, opacity: node.opacity }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Set opacity error:', errorMsg);
      fmcpPost({
        type: 'SET_NODE_OPACITY_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // SET_NODE_CORNER_RADIUS - Set corner radius on a node
  // ============================================================================
  else if (msg.type === 'SET_NODE_CORNER_RADIUS') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Setting corner radius on node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (!('cornerRadius' in node)) {
        throw new Error('Node type ' + node.type + ' does not support corner radius');
      }

      node.cornerRadius = msg.radius;

      console.log('🌉 [F-MCP ATezer Bridge] Corner radius set to:', msg.radius);

      fmcpPost({
        type: 'SET_NODE_CORNER_RADIUS_RESULT',
        requestId: msg.requestId,
        success: true,
        node: { id: node.id, name: node.name, cornerRadius: node.cornerRadius }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Set corner radius error:', errorMsg);
      fmcpPost({
        type: 'SET_NODE_CORNER_RADIUS_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // CLONE_NODE - Clone/duplicate a node
  // ============================================================================
  else if (msg.type === 'CLONE_NODE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Cloning node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (!('clone' in node)) {
        throw new Error('Node type ' + node.type + ' does not support cloning');
      }

      var clonedNode = node.clone();

      console.log('🌉 [F-MCP ATezer Bridge] Node cloned:', clonedNode.id);

      fmcpPost({
        type: 'CLONE_NODE_RESULT',
        requestId: msg.requestId,
        success: true,
        node: { id: clonedNode.id, name: clonedNode.name, x: clonedNode.x, y: clonedNode.y }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Clone node error:', errorMsg);
      fmcpPost({
        type: 'CLONE_NODE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // CLONE_SCREEN_TO_DEVICE (v1.8.1+) - HIGH-LEVEL: Clone screen and adapt to device
  //
  // Clones the source node, preserves library instances + bound variables,
  // resizes the root to target dimensions (handling auto-layout correctly),
  // positions the clone (auto or explicit), and returns the new node ID.
  // ============================================================================
  else if (msg.type === 'CLONE_SCREEN_TO_DEVICE') {
    // v1.8.2: Track clonedNode outside try so cleanup can run on error
    var clonedNode = null;
    try {
      console.log('🌉 [F-MCP] Clone screen to device:', msg.sourceNodeId, '→', msg.targetDeviceName);

      var sourceNode = await fmcpNodeById(msg.sourceNodeId);
      if (!sourceNode) throw new Error('Source node not found: ' + msg.sourceNodeId);
      if (!('clone' in sourceNode)) {
        throw new Error('Source node type ' + sourceNode.type + ' does not support cloning');
      }

      // v1.8.2: Warn if source is too large (will likely timeout)
      var sourceChildCount = 0;
      if ('children' in sourceNode && sourceNode.children) {
        sourceChildCount = sourceNode.children.length;
      }
      if (sourceChildCount > 20) {
        console.warn('🌉 [F-MCP] Source has ' + sourceChildCount + ' children — clone may be slow.');
      }

      // Ensure the page containing the source is loaded (dynamic-page mode)
      var sourcePage = sourceNode;
      while (sourcePage.parent && sourcePage.parent.type !== 'PAGE' && sourcePage.parent.type !== 'DOCUMENT') {
        sourcePage = sourcePage.parent;
      }
      if (sourcePage.parent && sourcePage.parent.type === 'PAGE' && sourcePage.parent.loadAsync) {
        await sourcePage.parent.loadAsync();
      }

      // Clone — Figma auto-places at (original.x+10, original.y+10) in same parent
      clonedNode = sourceNode.clone();
      console.log('🌉 [F-MCP] Cloned:', clonedNode.id);

      // Reparent if requested
      if (msg.targetParentId) {
        var targetParent = await fmcpNodeById(msg.targetParentId);
        if (targetParent && 'appendChild' in targetParent) {
          targetParent.appendChild(clonedNode);
        } else {
          console.warn('🌉 [F-MCP] Target parent not found or cannot append:', msg.targetParentId);
        }
      }

      // Explicit position — or auto-place to the right of the source
      if (msg.position) {
        clonedNode.x = msg.position.x;
        clonedNode.y = msg.position.y;
      } else {
        // Auto: place to the right of source + 100px gap
        if ('x' in sourceNode && 'width' in sourceNode) {
          clonedNode.x = sourceNode.x + sourceNode.width + 100;
          clonedNode.y = sourceNode.y;
        }
      }

      // Resize to target device dimensions
      // For auto-layout frames, we must switch sizingMode to FIXED first,
      // otherwise resize() is a no-op because the frame "hugs" its content.
      var wasHuggingX = false;
      var wasHuggingY = false;
      if ('layoutMode' in clonedNode && clonedNode.layoutMode !== 'NONE') {
        if (clonedNode.primaryAxisSizingMode === 'AUTO') {
          wasHuggingX = clonedNode.layoutMode === 'HORIZONTAL';
          wasHuggingY = clonedNode.layoutMode === 'VERTICAL';
          clonedNode.primaryAxisSizingMode = 'FIXED';
        }
        if (clonedNode.counterAxisSizingMode === 'AUTO') {
          if (clonedNode.layoutMode === 'HORIZONTAL') wasHuggingY = true;
          if (clonedNode.layoutMode === 'VERTICAL') wasHuggingX = true;
          clonedNode.counterAxisSizingMode = 'FIXED';
        }
      }

      if ('resize' in clonedNode) {
        try {
          clonedNode.resize(msg.targetWidth, msg.targetHeight);
        } catch (resizeErr) {
          console.warn('🌉 [F-MCP] Resize error (may be a constraint):', resizeErr.message);
        }
      }

      // Name the clone
      if (msg.newName) {
        clonedNode.name = msg.newName;
      } else if ('name' in clonedNode) {
        clonedNode.name = sourceNode.name + ' — ' + msg.targetDeviceName;
      }

      // Count preserved elements for reporting
      var instanceCount = 0;
      var libraryInstanceCount = 0;
      var boundVarCount = 0;
      if ('findAllWithCriteria' in clonedNode) {
        try {
          var instances = clonedNode.findAllWithCriteria({ types: ['INSTANCE'] }) || [];
          instanceCount = instances.length;
          for (var i = 0; i < instances.length; i++) {
            var inst = instances[i];
            try {
              // async-first: dynamic-page'de senkron getter throw eder
              var mc = inst.getMainComponentAsync ? await inst.getMainComponentAsync() : inst.mainComponent;
              var remote = mc && (mc.remote || (mc.parent && mc.parent.remote));
              if (remote) libraryInstanceCount++;
            } catch (e) { /* skip */ }
          }
        } catch (e) { /* skip */ }
      }
      // Walk the tree counting boundVariables (iterative, stack-safe)
      var stack = [clonedNode];
      var totalNodes = 0;
      while (stack.length > 0) {
        var n = stack.pop();
        totalNodes++;
        if (n && n.boundVariables && Object.keys(n.boundVariables).length > 0) {
          boundVarCount++;
        }
        if (n && n.children) {
          for (var ci = 0; ci < n.children.length; ci++) stack.push(n.children[ci]);
        }
      }

      fmcpPost({
        type: 'CLONE_SCREEN_TO_DEVICE_RESULT',
        requestId: msg.requestId,
        success: true,
        clone: {
          id: clonedNode.id,
          name: clonedNode.name,
          x: clonedNode.x,
          y: clonedNode.y,
          width: clonedNode.width,
          height: clonedNode.height,
          layoutMode: clonedNode.layoutMode || 'NONE',
        },
        source: {
          id: sourceNode.id,
          name: sourceNode.name,
        },
        targetDevice: {
          name: msg.targetDeviceName,
          width: msg.targetWidth,
          height: msg.targetHeight,
        },
        preserved: {
          totalNodes: totalNodes,
          instanceCount: instanceCount,
          libraryInstanceCount: libraryInstanceCount,
          boundVariableCount: boundVarCount,
        },
      });
    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP] Clone to device error:', errorMsg);

      // v1.8.2: Orphan cleanup — remove half-finished clone to prevent duplicates
      var cleanedUp = false;
      if (clonedNode) {
        try {
          clonedNode.remove();
          cleanedUp = true;
          console.log('🌉 [F-MCP] Cleaned up orphan clone after error');
        } catch (cleanupErr) {
          console.warn('🌉 [F-MCP] Orphan cleanup failed:', cleanupErr.message);
        }
      }

      fmcpPost({
        type: 'CLONE_SCREEN_TO_DEVICE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg,
        orphanCleanedUp: cleanedUp,
      });
    }
  }

  // ============================================================================
  // VALIDATE_SCREEN (v1.8.1+) - DS compliance audit
  //
  // Walks a node tree (iterative, stack-safe) and computes 3 metrics:
  //   - instanceCoverage    — % of nodes that are library instances
  //   - autoLayoutCoverage  — % of frames with layoutMode != NONE
  //   - tokenBindingCoverage — % of stylable nodes with boundVariables
  // Returns aggregate score (weighted 40/30/30) + violations list.
  // Read-only — does not mutate the file.
  // ============================================================================
  else if (msg.type === 'VALIDATE_SCREEN') {
    try {
      console.log('🌉 [F-MCP] Validate screen:', msg.nodeId);

      var rootNode = await fmcpNodeById(msg.nodeId);
      if (!rootNode) throw new Error('Node not found: ' + msg.nodeId);

      // v1.8.2 OPTIMIZATION: Two-pass validation to avoid serial await on getMainComponentAsync
      // Pass 1: iterative walk, collect node tree + instance list (no async calls)
      // Pass 2: Promise.all on getMainComponentAsync for all instances in parallel
      // This cuts 100+ node validation from ~60s to ~5s.

      // v1.9.4: detailed param — if true, collect hardcoded samples + overflow + primitive fallbacks.
      var detailed = msg.detailed === true;

      // Iterative tree walk (stack-safe for deep trees up to 10,000+ nodes)
      var metrics = {
        totalNodes: 0,
        frameNodes: 0,
        autoLayoutFrames: 0,
        instanceNodes: 0,
        libraryInstanceNodes: 0,
        stylableNodes: 0,
        nodesWithBindings: 0,
        // v1.9.4: extra coverage metrics
        boundFills: 0,
        unboundSolidFills: 0,
        paddingsTotal: 0,
        paddingsBound: 0,
        itemSpacingTotal: 0,
        itemSpacingBound: 0,
        radiusTotal: 0,
        radiusBound: 0,
        textsTotal: 0,
        textsWithStyle: 0,
        textsHardcodedFontSize: 0,
        textColorsTotal: 0,
        textColorsBound: 0,
        strokesTotal: 0,
        strokesBound: 0,
        // additive: style-sourced / typography-variable / non-solid / effect accounting
        styledFills: 0,
        styledStrokes: 0,
        nonSolidPaints: {},
        textsWithTypographyVariables: 0,
        textsMixedStyle: 0,
        effectsTotal: 0,
        effectsBound: 0,
        effectsStyled: 0,
      };
      var violations = [];
      var violationsTotal = 0;
      var maxViolations = 20; // cap to keep response small
      function addViolation(v) {
        violationsTotal++;
        if (violations.length < maxViolations) violations.push(v);
      }
      var instanceNodesList = []; // v1.8.2: collect for batch resolve

      // v1.9.4: detailed mode samples (capped small)
      var hardcodedHexSamples = [];
      var hardcodedFontSizeSamples = [];
      var primitiveFallbacks = [];
      var maxSamples = 8;

      var walkStack = [rootNode];
      var visited = 0;
      var maxVisit = 5000; // safety cap

      while (walkStack.length > 0 && visited < maxVisit) {
        var node = walkStack.pop();
        visited++;
        metrics.totalNodes++;

        // Instance check — DEFER async resolve to Pass 2
        if (node.type === 'INSTANCE') {
          metrics.instanceNodes++;
          // dynamic-page: only getMainComponentAsync is allowed (resolved in Pass 2)
          instanceNodesList.push(node);
        }

        // Frame auto-layout check
        if (node.type === 'FRAME' || node.type === 'COMPONENT' || node.type === 'COMPONENT_SET' || node.type === 'INSTANCE' || node.type === 'SLOT') {
          metrics.frameNodes++;
          if ('layoutMode' in node && node.layoutMode && node.layoutMode !== 'NONE') {
            metrics.autoLayoutFrames++;
          } else if (node.type === 'FRAME' || node.type === 'COMPONENT' || node.type === 'SLOT') {
            addViolation({
              nodeId: node.id,
              nodeName: node.name,
              category: 'NO_AUTO_LAYOUT',
              severity: 'HIGH',
              message: "Frame '" + (node.name || node.id) + "' has no auto-layout (layoutMode=NONE). Not responsive.",
            });
          }
        }

        // Token binding check (any node with fills/strokes/effects that can have bound variables)
        if ('fills' in node || 'strokes' in node || 'effects' in node) {
          metrics.stylableNodes++;
          var hasBindings = false;
          try {
            if (node.boundVariables && Object.keys(node.boundVariables).length > 0) {
              hasBindings = true;
            }
          } catch (e) { /* skip */ }
          // Style-sourced bindings count as bound for the score (same as the violations list / coverage).
          var styleBound = false;
          try {
            if (fmcpHasStyleId(node, 'fillStyleId') || fmcpHasStyleId(node, 'strokeStyleId') || fmcpHasStyleId(node, 'effectStyleId')) {
              styleBound = true;
            } else if (node.type === 'TEXT') {
              var tsrc = fmcpTextTypographySource(node);
              if (tsrc === 'style' || tsrc === 'mixed-styled' || tsrc === 'variables') styleBound = true;
            }
          } catch (e) { /* skip */ }
          if (hasBindings || styleBound) metrics.nodesWithBindings++;
          if (hasBindings) {
            // variable-bound: no hardcoded-fill violation here
          } else if (node.type !== 'INSTANCE') {
            // Skip instances — their bindings come from the main component.
            // A style-sourced fill or a non-SOLID paint (gradient, image, video, pattern, shader)
            // is not "hardcoded": only a visible SOLID paint with neither variable nor style is.
            var hfc = fmcpClassifyPaints(node, 'fills', true);
            if (hfc.solidUnbound > 0) {
              addViolation({
                nodeId: node.id,
                nodeName: node.name,
                category: 'HARDCODED_FILL',
                severity: 'HIGH',
                message: "Node '" + (node.name || node.id) + "' has hardcoded fills (no boundVariables). Bind to DS token.",
              });
            }
          }
        }

        // v1.9.4: Granular bind coverage — fills/strokes/paddings/radius/itemSpacing/text
        // Separate from stylableNodes/nodesWithBindings (which is coarse grained).
        try {
          if (node.type !== 'INSTANCE') {
            var gfc = fmcpClassifyPaints(node, 'fills', true);
            metrics.boundFills += gfc.solidBound + gfc.solidStyled;
            metrics.styledFills += gfc.solidStyled;
            metrics.unboundSolidFills += gfc.solidUnbound;
            for (var nsk in gfc.nonSolid) {
              if (Object.prototype.hasOwnProperty.call(gfc.nonSolid, nsk)) metrics.nonSolidPaints[nsk] = (metrics.nonSolidPaints[nsk] || 0) + gfc.nonSolid[nsk];
            }
            if (detailed && hardcodedHexSamples.length < maxSamples) {
              for (var ui = 0; ui < gfc.unboundIndexes.length && hardcodedHexSamples.length < maxSamples; ui++) {
                var c = node.fills[gfc.unboundIndexes[ui]].color;
                var hex = '#' + [c.r, c.g, c.b].map(function (v) { return Math.round(v * 255).toString(16).padStart(2, '0'); }).join('');
                hardcodedHexSamples.push({ node: node.name, type: node.type, hex: hex });
              }
            }
            var gsc = fmcpClassifyPaints(node, 'strokes', false);
            var strokeSolids = gsc.solidBound + gsc.solidStyled + gsc.solidUnbound;
            metrics.strokesTotal += strokeSolids;
            metrics.strokesBound += gsc.solidBound + gsc.solidStyled;
            metrics.styledStrokes += gsc.solidStyled;
            var gec = fmcpClassifyEffects(node);
            metrics.effectsTotal += gec.total;
            metrics.effectsBound += gec.bound;
            metrics.effectsStyled += gec.styled;
          }
        } catch (e) { /* skip */ }

        if (node.type === 'FRAME' || node.type === 'COMPONENT' || node.type === 'INSTANCE' || node.type === 'SLOT') {
          try {
            var padProps = ['paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight'];
            for (var pi = 0; pi < padProps.length; pi++) {
              var pp = padProps[pi];
              if (typeof node[pp] === 'number' && node[pp] > 0) {
                metrics.paddingsTotal++;
                if (node.boundVariables && node.boundVariables[pp]) metrics.paddingsBound++;
              }
            }
            if (typeof node.itemSpacing === 'number' && node.itemSpacing > 0) {
              metrics.itemSpacingTotal++;
              if (node.boundVariables && node.boundVariables.itemSpacing) metrics.itemSpacingBound++;
            }
            var radProps = ['cornerRadius', 'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius'];
            for (var ri = 0; ri < radProps.length; ri++) {
              var rp = radProps[ri];
              if (typeof node[rp] === 'number' && node[rp] > 0) {
                metrics.radiusTotal++;
                if (node.boundVariables && node.boundVariables[rp]) metrics.radiusBound++;
              }
            }
            // v1.9.4 detailed: flag primitive frames that *should* have been components
            if (detailed && node.type === 'FRAME' && node !== rootNode && primitiveFallbacks.length < maxSamples && node.children && node.children.length >= 2) {
              var onlyPrimitives = true;
              for (var cpi = 0; cpi < node.children.length; cpi++) {
                if (node.children[cpi].type === 'INSTANCE') { onlyPrimitives = false; break; }
              }
              if (onlyPrimitives) primitiveFallbacks.push({ name: node.name, childCount: node.children.length });
            }
          } catch (e) { /* skip */ }
        }

        if (node.type === 'TEXT') {
          try {
            metrics.textsTotal++;
            // Typography source: text style, per-range styles, or typography variables all count as tokenized.
            var typoSrc = fmcpTextTypographySource(node);
            if (typoSrc === 'style' || typoSrc === 'mixed-styled') {
              metrics.textsWithStyle++;
              if (typoSrc === 'mixed-styled') metrics.textsMixedStyle++;
            } else if (typoSrc === 'variables') {
              metrics.textsWithStyle++;
              metrics.textsWithTypographyVariables++;
            } else if (typoSrc === 'mixed') {
              // ranges not resolvable: neither confirmed styled nor confirmed hardcoded
              metrics.textsMixedStyle++;
            } else {
              metrics.textsHardcodedFontSize++;
              if (detailed && hardcodedFontSizeSamples.length < maxSamples) {
                hardcodedFontSizeSamples.push({
                  text: String(node.characters || '').slice(0, 40),
                  fontSize: fmcpIsMixed(node.fontSize) ? 'mixed' : node.fontSize,
                  fontName: fmcpIsMixed(node.fontName) ? 'mixed' : node.fontName,
                });
              }
            }
            var tcs = fmcpTextColorState(node);
            if (tcs === 'bound' || tcs === 'unbound') {
              metrics.textColorsTotal++;
              if (tcs === 'bound') metrics.textColorsBound++;
            }
          } catch (e) { /* skip */ }
        }

        // Push children
        if (node.children) {
          for (var ci = 0; ci < node.children.length; ci++) {
            walkStack.push(node.children[ci]);
          }
        }
      }

      // v1.8.2 Pass 2: Batch-resolve deferred instance mainComponents via Promise.all
      // This is ~10x faster than serial await in the walk loop above
      if (instanceNodesList.length > 0 && typeof Promise.all === 'function') {
        try {
          var mcPromises = instanceNodesList.map(function (inst) {
            if (inst.getMainComponentAsync) {
              return inst.getMainComponentAsync().catch(function () { return null; });
            }
            return Promise.resolve(null);
          });
          var mcResults = await Promise.all(mcPromises);
          for (var mi = 0; mi < mcResults.length; mi++) {
            var mc = mcResults[mi];
            if (mc) {
              var isRemote = mc.remote || (mc.parent && mc.parent.remote);
              if (isRemote) metrics.libraryInstanceNodes++;
            }
          }
        } catch (batchErr) {
          console.warn('🌉 [F-MCP] Pass 2 batch mainComponent resolve failed:', batchErr.message);
        }
      }

      // Compute scores (percentages)
      var instanceCoverage = metrics.totalNodes > 0
        ? Math.round((metrics.libraryInstanceNodes / Math.max(1, metrics.totalNodes)) * 100)
        : 0;
      var autoLayoutCoverage = metrics.frameNodes > 0
        ? Math.round((metrics.autoLayoutFrames / metrics.frameNodes) * 100)
        : 100;
      var tokenBindingCoverage = metrics.stylableNodes > 0
        ? Math.round((metrics.nodesWithBindings / metrics.stylableNodes) * 100)
        : 100;

      // Weighted aggregate (instance 40%, binding 30%, layout 30%)
      // Note: instanceCoverage is vs total nodes which is lenient — library components
      // contain many internal nodes that aren't instances themselves. We cap the
      // library instance ratio so single instances don't drag the score too low.
      // If at least 1 library instance exists, give partial credit up to 70 for this axis.
      var normalizedInstanceScore = metrics.libraryInstanceNodes === 0
        ? 0
        : Math.min(100, Math.max(30, instanceCoverage * 3));
      var score = Math.round(
        (normalizedInstanceScore * 0.4) +
        (tokenBindingCoverage * 0.3) +
        (autoLayoutCoverage * 0.3)
      );

      var minScore = typeof msg.minScore === 'number' ? msg.minScore : 80;
      var passed = score >= minScore;

      var recommendation = passed
        ? 'Score ' + score + '/100 passed minimum ' + minScore + '. Screen is DS-compliant.'
        : 'Score ' + score + '/100 is below minimum ' + minScore + '. Consider deleting this screen and rebuilding using ' +
          'DS components (figma_instantiate_component) and token bindings (figma_bind_variable).';

      // v1.9.4: granular bind coverage percentages
      function pct(b, t) { return t > 0 ? Math.round((b / t) * 100) : 100; }
      var fillsTotal = metrics.boundFills + metrics.unboundSolidFills;
      var coverage = {
        fills: { bound: metrics.boundFills, total: fillsTotal, pct: pct(metrics.boundFills, fillsTotal) },
        paddings: { bound: metrics.paddingsBound, total: metrics.paddingsTotal, pct: pct(metrics.paddingsBound, metrics.paddingsTotal) },
        itemSpacing: { bound: metrics.itemSpacingBound, total: metrics.itemSpacingTotal, pct: pct(metrics.itemSpacingBound, metrics.itemSpacingTotal) },
        radius: { bound: metrics.radiusBound, total: metrics.radiusTotal, pct: pct(metrics.radiusBound, metrics.radiusTotal) },
        textStyle: { withStyle: metrics.textsWithStyle, hardcoded: metrics.textsHardcodedFontSize, total: metrics.textsTotal, pct: pct(metrics.textsWithStyle, metrics.textsTotal) },
        textColor: { bound: metrics.textColorsBound, total: metrics.textColorsTotal, pct: pct(metrics.textColorsBound, metrics.textColorsTotal) },
        strokes: { bound: metrics.strokesBound, total: metrics.strokesTotal, pct: pct(metrics.strokesBound, metrics.strokesTotal) },
      };
      // Additive accounting: style-sourced bindings, typography variables, non-solid paints, effects.
      coverage.fills.viaStyle = metrics.styledFills;
      coverage.strokes.viaStyle = metrics.styledStrokes;
      coverage.textStyle.viaTypographyVariables = metrics.textsWithTypographyVariables;
      coverage.textStyle.mixed = metrics.textsMixedStyle;
      coverage.effects = { bound: metrics.effectsBound, viaStyle: metrics.effectsStyled, unbound: metrics.effectsTotal - metrics.effectsBound - metrics.effectsStyled, total: metrics.effectsTotal };
      if (Object.keys(metrics.nonSolidPaints).length > 0) coverage.nonSolidPaints = metrics.nonSolidPaints; // gradients/images/...: not judged as hardcoded

      // v1.9.4: overflow check (root level auto-layout containers)
      var overflow = null;
      var overflowSkippedReason = null;
      try {
        // Only in-flow children count: hidden and ABSOLUTE-positioned children do not take
        // part in auto layout, and a WRAP row/column lays out in several lines (no single sum).
        var flowChildren = [];
        if (rootNode.children) {
          for (var fci = 0; fci < rootNode.children.length; fci++) {
            var fch = rootNode.children[fci];
            if (fch.visible === false) continue;
            if (fch.layoutPositioning === 'ABSOLUTE') continue;
            flowChildren.push(fch);
          }
        }
        if (rootNode.layoutWrap === 'WRAP' && (rootNode.layoutMode === 'VERTICAL' || rootNode.layoutMode === 'HORIZONTAL')) {
          overflowSkippedReason = 'WRAP';
        } else if (rootNode.layoutMode === 'VERTICAL' && rootNode.children) {
          var contentH = 0;
          for (var chi = 0; chi < flowChildren.length; chi++) contentH += (flowChildren[chi].height || 0);
          if (rootNode.itemSpacing) contentH += rootNode.itemSpacing * Math.max(0, flowChildren.length - 1);
          contentH += (rootNode.paddingTop || 0) + (rootNode.paddingBottom || 0);
          overflow = {
            axis: 'VERTICAL',
            frameSize: Math.round(rootNode.height || 0),
            contentSize: Math.round(contentH),
            overflowPx: Math.round(contentH - (rootNode.height || 0)),
            clipsContent: !!rootNode.clipsContent,
          };
        } else if (rootNode.layoutMode === 'HORIZONTAL' && rootNode.children) {
          var contentW = 0;
          for (var cwi = 0; cwi < flowChildren.length; cwi++) contentW += (flowChildren[cwi].width || 0);
          if (rootNode.itemSpacing) contentW += rootNode.itemSpacing * Math.max(0, flowChildren.length - 1);
          contentW += (rootNode.paddingLeft || 0) + (rootNode.paddingRight || 0);
          overflow = {
            axis: 'HORIZONTAL',
            frameSize: Math.round(rootNode.width || 0),
            contentSize: Math.round(contentW),
            overflowPx: Math.round(contentW - (rootNode.width || 0)),
            clipsContent: !!rootNode.clipsContent,
          };
        } else if (rootNode.layoutMode === 'GRID') {
          overflowSkippedReason = 'GRID';
        }
      } catch (e) { overflow = null; }

      var response = {
        type: 'VALIDATE_SCREEN_RESULT',
        requestId: msg.requestId,
        success: true,
        score: score,
        passed: passed,
        minScore: minScore,
        breakdown: {
          instanceCoverage: instanceCoverage,
          libraryInstanceCount: metrics.libraryInstanceNodes,
          totalInstances: metrics.instanceNodes,
          autoLayoutCoverage: autoLayoutCoverage,
          autoLayoutFrames: metrics.autoLayoutFrames,
          totalFrames: metrics.frameNodes,
          tokenBindingCoverage: tokenBindingCoverage,
          nodesWithBindings: metrics.nodesWithBindings,
          totalStylable: metrics.stylableNodes,
        },
        coverage: coverage, // v1.9.4: granular coverage
        overflow: overflow, // v1.9.4: root auto-layout overflow
        violations: violations,
        violationCount: violations.length,
        violationCapped: violations.length >= maxViolations,
        totalNodesWalked: visited,
        recommendation: recommendation,
      };
      // Additive honesty fields: real violation count, node-walk cap, sample caps, skipped overflow.
      response.violationsTotal = violationsTotal;
      if (walkStack.length > 0) {
        response.capped = true;
        response.nodesNotWalked = walkStack.length; // lower bound: queued nodes never visited
        response.maxNodesWalked = maxVisit;
      }
      if (overflowSkippedReason) response.overflowSkippedReason = overflowSkippedReason;

      // v1.9.4: detailed mode — hardcoded samples + primitive fallbacks
      if (detailed) {
        response.samples = {
          hardcodedHex: hardcodedHexSamples,
          hardcodedFontSize: hardcodedFontSizeSamples,
          primitiveFrames: primitiveFallbacks,
        };
        if (hardcodedHexSamples.length >= maxSamples || hardcodedFontSizeSamples.length >= maxSamples || primitiveFallbacks.length >= maxSamples) {
          response.samplesCapped = { limit: maxSamples, hardcodedHex: hardcodedHexSamples.length >= maxSamples, hardcodedFontSize: hardcodedFontSizeSamples.length >= maxSamples, primitiveFrames: primitiveFallbacks.length >= maxSamples };
        }
      }

      fmcpPost(response);
    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP] Validate screen error:', errorMsg);
      fmcpPost({
        type: 'VALIDATE_SCREEN_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg,
      });
    }
  }

  // ============================================================================
  // CREATE_MINI_DS (v1.9.7) — Boş dosyada minimal Design System kur.
  // 2-phase batched: Phase 1 = Variable Collections + Variables + Text Styles
  //                  Phase 2 = Components (Button/Input/Card)
  // Her phase ayrı promise chain, timeout 30s içinde tamamlanır.
  // ============================================================================
  else if (msg.type === 'CREATE_MINI_DS') {
    try {
      console.log('🌉 [F-MCP v1.9.7] CREATE_MINI_DS starting...');

      var primaryColor = msg.primaryColor || '#1464FF';
      var fontFamily = msg.fontFamily || 'Inter';
      var dsName = msg.name || 'Mini DS';
      var includeComponents = msg.includeComponents !== false;

      // ---------- Hex → RGB ----------
      function hexToRgb(hex) {
        var h = hex.replace('#', '');
        if (h.length === 3) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2];
        var r = parseInt(h.slice(0,2), 16) / 255;
        var g = parseInt(h.slice(2,4), 16) / 255;
        var b = parseInt(h.slice(4,6), 16) / 255;
        return { r: r, g: g, b: b };
      }
      function mix(a, b, t) { return { r: a.r*(1-t)+b.r*t, g: a.g*(1-t)+b.g*t, b: a.b*(1-t)+b.b*t }; }

      var primaryRgb = hexToRgb(primaryColor);
      var black = { r: 0, g: 0, b: 0 };
      var white = { r: 1, g: 1, b: 1 };

      // ---------- PHASE 1: Variable Collections + Variables + Text Styles ----------
      var colorCollection = figma.variables.createVariableCollection(dsName + ' — Colors');
      var modeId = colorCollection.defaultModeId;
      var colorVars = {};

      function addColorVar(name, rgb) {
        var v = figma.variables.createVariable(name, colorCollection, 'COLOR');
        v.setValueForMode(modeId, rgb);
        colorVars[name] = v;
      }

      addColorVar('primary/default', primaryRgb);
      addColorVar('primary/hover', mix(primaryRgb, black, 0.1));
      addColorVar('primary/disabled', mix(primaryRgb, white, 0.5));
      addColorVar('bg/level-0', white);
      addColorVar('bg/level-1', { r: 0.97, g: 0.97, b: 0.98 });
      addColorVar('bg/level-2', { r: 0.93, g: 0.94, b: 0.96 });
      addColorVar('text/primary', { r: 0.1, g: 0.1, b: 0.1 });
      addColorVar('text/secondary', { r: 0.4, g: 0.4, b: 0.45 });
      addColorVar('text/on-primary', white);
      addColorVar('success/default', { r: 0.18, g: 0.73, b: 0.39 });
      addColorVar('error/default', { r: 0.91, g: 0.22, b: 0.27 });
      addColorVar('warning/default', { r: 0.98, g: 0.69, b: 0.13 });

      var sizingCollection = figma.variables.createVariableCollection(dsName + ' — Sizing');
      var sizingMode = sizingCollection.defaultModeId;
      var sizingVars = {};
      function addSizingVar(name, value) {
        var v = figma.variables.createVariable(name, sizingCollection, 'FLOAT');
        v.setValueForMode(sizingMode, value);
        sizingVars[name] = v;
      }
      addSizingVar('spacing/xs', 4);
      addSizingVar('spacing/sm', 8);
      addSizingVar('spacing/md', 16);
      addSizingVar('spacing/lg', 24);
      addSizingVar('spacing/xl', 32);
      addSizingVar('radius/sm', 4);
      addSizingVar('radius/md', 8);
      addSizingVar('radius/lg', 16);

      // Text Styles (font loading required)
      await figma.loadFontAsync({ family: fontFamily, style: 'Semi Bold' }).catch(function() {});
      await figma.loadFontAsync({ family: fontFamily, style: 'Regular' }).catch(function() {});

      function createTextStyle(name, fontSize, lineHeight, fontStyle) {
        var ts = figma.createTextStyle();
        ts.name = name;
        try {
          ts.fontName = { family: fontFamily, style: fontStyle };
          ts.fontSize = fontSize;
          ts.lineHeight = { unit: 'PIXELS', value: lineHeight };
        } catch (e) {
          console.warn('TextStyle ' + name + ' font set failed:', e.message);
        }
        return ts;
      }

      var titleStyle = createTextStyle(dsName + '/Title/Large', 24, 32, 'Semi Bold');
      var bodyStyle = createTextStyle(dsName + '/Body/Default', 14, 20, 'Regular');
      var captionStyle = createTextStyle(dsName + '/Caption/Small', 12, 16, 'Regular');

      console.log('🌉 [F-MCP v1.9.7] Phase 1 done — variables + text styles created');

      // ---------- PHASE 2: Components ----------
      var componentIds = {};
      if (includeComponents) {
        // Button component
        var buttonFrame = figma.createFrame();
        buttonFrame.name = dsName + '/Button/Primary';
        buttonFrame.layoutMode = 'HORIZONTAL';
        buttonFrame.primaryAxisSizingMode = 'AUTO';
        buttonFrame.counterAxisSizingMode = 'AUTO';
        buttonFrame.primaryAxisAlignItems = 'CENTER';
        buttonFrame.counterAxisAlignItems = 'CENTER';
        buttonFrame.setBoundVariable('paddingLeft', sizingVars['spacing/md']);
        buttonFrame.setBoundVariable('paddingRight', sizingVars['spacing/md']);
        buttonFrame.setBoundVariable('paddingTop', sizingVars['spacing/sm']);
        buttonFrame.setBoundVariable('paddingBottom', sizingVars['spacing/sm']);
        buttonFrame.setBoundVariable('cornerRadius', sizingVars['radius/md']);
        buttonFrame.fills = [figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: primaryRgb }, 'color', colorVars['primary/default'])];

        var buttonText = figma.createText();
        try {
          buttonText.fontName = { family: fontFamily, style: 'Semi Bold' };
          buttonText.characters = 'Button';
          await buttonText.setTextStyleIdAsync(bodyStyle.id).catch(function() {});
          buttonText.fills = [figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }, 'color', colorVars['text/on-primary'])];
        } catch (e) { console.warn('Button text fail:', e.message); }
        buttonFrame.appendChild(buttonText);
        var buttonComp = figma.createComponentFromNode(buttonFrame);
        componentIds.button = buttonComp.id;

        // Input component
        var inputFrame = figma.createFrame();
        inputFrame.name = dsName + '/Input/Default';
        inputFrame.resize(240, 40);
        inputFrame.layoutMode = 'HORIZONTAL';
        inputFrame.primaryAxisAlignItems = 'CENTER';
        inputFrame.setBoundVariable('paddingLeft', sizingVars['spacing/md']);
        inputFrame.setBoundVariable('paddingRight', sizingVars['spacing/md']);
        inputFrame.setBoundVariable('cornerRadius', sizingVars['radius/md']);
        inputFrame.fills = [figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: { r: 0.97, g: 0.97, b: 0.98 } }, 'color', colorVars['bg/level-1'])];
        inputFrame.strokes = [figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: { r: 0.9, g: 0.9, b: 0.92 } }, 'color', colorVars['bg/level-2'])];
        inputFrame.strokeWeight = 1;

        var placeholder = figma.createText();
        try {
          placeholder.fontName = { family: fontFamily, style: 'Regular' };
          placeholder.characters = 'Placeholder';
          await placeholder.setTextStyleIdAsync(bodyStyle.id).catch(function() {});
          placeholder.fills = [figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: { r: 0.4, g: 0.4, b: 0.45 } }, 'color', colorVars['text/secondary'])];
        } catch (e) {}
        inputFrame.appendChild(placeholder);
        var inputComp = figma.createComponentFromNode(inputFrame);
        componentIds.input = inputComp.id;

        // Card component
        var cardFrame = figma.createFrame();
        cardFrame.name = dsName + '/Card/Default';
        cardFrame.layoutMode = 'VERTICAL';
        cardFrame.primaryAxisSizingMode = 'AUTO';
        cardFrame.counterAxisSizingMode = 'AUTO';
        cardFrame.setBoundVariable('paddingLeft', sizingVars['spacing/lg']);
        cardFrame.setBoundVariable('paddingRight', sizingVars['spacing/lg']);
        cardFrame.setBoundVariable('paddingTop', sizingVars['spacing/lg']);
        cardFrame.setBoundVariable('paddingBottom', sizingVars['spacing/lg']);
        cardFrame.setBoundVariable('itemSpacing', sizingVars['spacing/sm']);
        cardFrame.setBoundVariable('cornerRadius', sizingVars['radius/lg']);
        cardFrame.fills = [figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }, 'color', colorVars['bg/level-0'])];
        cardFrame.strokes = [figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: { r: 0.93, g: 0.94, b: 0.96 } }, 'color', colorVars['bg/level-2'])];
        cardFrame.strokeWeight = 1;

        var cardTitle = figma.createText();
        try {
          cardTitle.fontName = { family: fontFamily, style: 'Semi Bold' };
          cardTitle.characters = 'Card title';
          await cardTitle.setTextStyleIdAsync(titleStyle.id).catch(function() {});
          cardTitle.fills = [figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: { r: 0.1, g: 0.1, b: 0.1 } }, 'color', colorVars['text/primary'])];
        } catch (e) {}
        cardFrame.appendChild(cardTitle);
        var cardComp = figma.createComponentFromNode(cardFrame);
        componentIds.card = cardComp.id;

        console.log('🌉 [F-MCP v1.9.7] Phase 2 done — 3 components created');
      }

      fmcpPost({
        type: 'CREATE_MINI_DS_RESULT',
        requestId: msg.requestId,
        success: true,
        dsName: dsName,
        variableCollectionIds: { colors: colorCollection.id, sizing: sizingCollection.id },
        textStyleIds: { title: titleStyle.id, body: bodyStyle.id, caption: captionStyle.id },
        componentIds: componentIds,
        summary: {
          colorVariableCount: Object.keys(colorVars).length,
          sizingVariableCount: Object.keys(sizingVars).length,
          textStyleCount: 3,
          componentCount: Object.keys(componentIds).length,
        },
        hint: "v1.9.7 Mini DS hazir. Ekran kurmak icin figma_execute kullan: importVariableByKeyAsync + importComponentByKeyAsync ile key'leri al, instance + setBoundVariable yaparak olustur.",
      });
    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP v1.9.7] CREATE_MINI_DS error:', errorMsg);
      fmcpPost({
        type: 'CREATE_MINI_DS_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg,
      });
    }
  }

  // ============================================================================
  // DELETE_NODE - Delete a node
  // ============================================================================
  else if (msg.type === 'DELETE_NODE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Deleting node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      var deletedInfo = { id: node.id, name: node.name };

      node.remove();

      console.log('🌉 [F-MCP ATezer Bridge] Node deleted');

      fmcpPost({
        type: 'DELETE_NODE_RESULT',
        requestId: msg.requestId,
        success: true,
        deleted: deletedInfo
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Delete node error:', errorMsg);
      fmcpPost({
        type: 'DELETE_NODE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // RENAME_NODE - Rename a node
  // ============================================================================
  else if (msg.type === 'RENAME_NODE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Renaming node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      var oldName = node.name;
      node.name = msg.newName;

      console.log('🌉 [F-MCP ATezer Bridge] Node renamed from "' + oldName + '" to "' + msg.newName + '"');

      fmcpPost({
        type: 'RENAME_NODE_RESULT',
        requestId: msg.requestId,
        success: true,
        node: { id: node.id, name: node.name, oldName: oldName }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Rename node error:', errorMsg);
      fmcpPost({
        type: 'RENAME_NODE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // SET_TEXT_CONTENT - Set text on a text node
  // ============================================================================
  else if (msg.type === 'SET_TEXT_CONTENT') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Setting text content on node:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (node.type !== 'TEXT') {
        throw new Error('Node must be a TEXT node. Got: ' + node.type);
      }

      // Load every font the text uses before editing: with mixed fonts node.fontName is
      // figma.mixed and loadFontAsync(figma.mixed) throws, so collect the per-range fonts.
      var fontsToLoad = [];
      var textLen = typeof node.characters === 'string' ? node.characters.length : 0;
      if (fmcpIsMixed(node.fontName)) {
        if (textLen > 0 && typeof node.getRangeAllFontNames === 'function') {
          fontsToLoad = node.getRangeAllFontNames(0, textLen);
        }
      } else if (node.fontName) {
        fontsToLoad = [node.fontName];
      }
      var missingFonts = [];
      for (var fli = 0; fli < fontsToLoad.length; fli++) {
        try {
          await figma.loadFontAsync(fontsToLoad[fli]);
        } catch (fontErr) {
          missingFonts.push({ family: fontsToLoad[fli].family, style: fontsToLoad[fli].style });
        }
      }
      if (missingFonts.length > 0) {
        var missingErr = new Error('Cannot edit text: font(s) could not be loaded (missing or unavailable): ' +
          missingFonts.map(function (f) { return f.family + ' ' + f.style; }).join(', '));
        missingErr.missingFonts = missingFonts;
        throw missingErr;
      }

      node.characters = msg.text;

      // Apply font properties if specified
      if (msg.fontSize) {
        node.fontSize = msg.fontSize;
      }

      console.log('🌉 [F-MCP ATezer Bridge] Text content set');

      fmcpPost({
        type: 'SET_TEXT_CONTENT_RESULT',
        requestId: msg.requestId,
        success: true,
        node: { id: node.id, name: node.name, characters: node.characters, fontsLoaded: fontsToLoad.length }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Set text content error:', errorMsg);
      var textErrResult = {
        type: 'SET_TEXT_CONTENT_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      };
      if (error && error.missingFonts) textErrResult.missingFonts = error.missingFonts;
      fmcpPost(textErrResult);
    }
  }

  // ============================================================================
  // CREATE_CHILD_NODE - Create a new child node
  // ============================================================================
  else if (msg.type === 'CREATE_CHILD_NODE') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Creating child node of type:', msg.nodeType);

      var parent = await fmcpNodeById(msg.parentId);
      if (!parent) {
        throw new Error('Parent node not found: ' + msg.parentId);
      }

      if (!('appendChild' in parent)) {
        throw new Error('Parent node type ' + parent.type + ' does not support children');
      }

      var newNode;
      var props = msg.properties || {};

      switch (msg.nodeType) {
        case 'RECTANGLE':
          newNode = figma.createRectangle();
          break;
        case 'ELLIPSE':
          newNode = figma.createEllipse();
          break;
        case 'FRAME':
          newNode = figma.createFrame();
          break;
        case 'TEXT':
          newNode = figma.createText();
          // Load default font
          await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });
          newNode.fontName = { family: 'Inter', style: 'Regular' };
          if (props.text) {
            newNode.characters = props.text;
          }
          break;
        case 'LINE':
          newNode = figma.createLine();
          break;
        case 'POLYGON':
          newNode = figma.createPolygon();
          break;
        case 'STAR':
          newNode = figma.createStar();
          break;
        case 'VECTOR':
          newNode = figma.createVector();
          break;
        default:
          throw new Error('Unsupported node type: ' + msg.nodeType);
      }

      // Apply common properties
      if (props.name) newNode.name = props.name;
      if (props.x !== undefined) newNode.x = props.x;
      if (props.y !== undefined) newNode.y = props.y;
      if (props.width !== undefined && props.height !== undefined) {
        newNode.resize(props.width, props.height);
      }

      // Apply fills if specified
      if (props.fills) {
        var processedFills = props.fills.map(function(fill) {
          if (fill.type === 'SOLID' && typeof fill.color === 'string') {
            var rgb = hexToFigmaRGB(fill.color);
            return {
              type: 'SOLID',
              color: { r: rgb.r, g: rgb.g, b: rgb.b },
              opacity: rgb.a !== undefined ? rgb.a : 1
            };
          }
          return fill;
        });
        newNode.fills = processedFills;
      }

      // Add to parent
      parent.appendChild(newNode);

      console.log('🌉 [F-MCP ATezer Bridge] Child node created:', newNode.id);

      fmcpPost({
        type: 'CREATE_CHILD_NODE_RESULT',
        requestId: msg.requestId,
        success: true,
        node: {
          id: newNode.id,
          name: newNode.name,
          type: newNode.type,
          x: newNode.x,
          y: newNode.y,
          width: newNode.width,
          height: newNode.height
        }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Create child node error:', errorMsg);
      fmcpPost({
        type: 'CREATE_CHILD_NODE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // CAPTURE_SCREENSHOT - Capture node screenshot using plugin exportAsync
  // This captures the CURRENT plugin runtime state (not cloud state like REST API)
  // ============================================================================
  else if (msg.type === 'CAPTURE_SCREENSHOT') {
    try {
      console.log('🌉 [F-MCP ATezer Bridge v1.9.5] Capturing screenshot for node:', msg.nodeId, 'returnMode:', msg.returnMode);

      var node = msg.nodeId ? await fmcpNodeById(msg.nodeId) : figma.currentPage;
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      // v1.8.0: Default JPG@1x q70 for context safety.
      var format = (msg.format || 'JPG').toUpperCase();
      var scale = msg.scale != null ? msg.scale : 1;
      var jpegQuality = msg.jpegQuality != null ? msg.jpegQuality : 70;
      // v1.9.5: returnMode (default 'file' which server translates to base64 + save)
      var returnMode = msg.returnMode || 'base64';  // plugin default stays base64; server wraps to file
      var regionStrategy = msg.regionStrategy || 'children';
      var maxRegions = msg.maxRegions != null ? msg.maxRegions : 8;

      function buildExportSettings() {
        var s = { format: format, constraint: { type: 'SCALE', value: scale } };
        if (format === 'JPG') s.quality = jpegQuality;
        return s;
      }

      // ---------- v1.9.5 MODE: summary ----------
      // No export. Just metadata.
      if (returnMode === 'summary') {
        var rootSummary = await buildNodeSummary(node, /*depth*/ 2);
        fmcpPost({
          type: 'CAPTURE_SCREENSHOT_RESULT',
          requestId: msg.requestId,
          success: true,
          mode: 'summary',
          summary: rootSummary,
        });
        return;
      }

      // ---------- v1.9.5 MODE: regions (children strategy) ----------
      if (returnMode === 'regions' && regionStrategy === 'children') {
        if (!node.children || node.children.length === 0) {
          fmcpPost({
            type: 'CAPTURE_SCREENSHOT_RESULT',
            requestId: msg.requestId,
            success: false,
            error: "Node has no children for regions mode. Use 'file' or 'summary' instead.",
          });
          return;
        }
        var regions = [];
        var children = node.children.slice(0, maxRegions);
        for (var ri = 0; ri < children.length; ri++) {
          var child = children[ri];
          if (!('exportAsync' in child)) continue;
          try {
            var cbytes = await fmcpReadBudget(child.exportAsync(buildExportSettings()), FMCP_READ_BUDGETS.exportImage, 'exportAsync');
            var cbase64 = figma.base64Encode(cbytes);
            regions.push({
              name: child.name,
              nodeId: child.id,
              type: child.type,
              image: {
                base64: cbase64,
                format: format,
                scale: scale,
                byteLength: cbytes.length,
                width: child.width,
                height: child.height,
              },
            });
          } catch (childErr) {
            fmcpForgetExtra(childErr);
            regions.push({
              name: child.name,
              nodeId: child.id,
              error: childErr && childErr.message ? childErr.message : String(childErr),
            });
          }
        }
        fmcpPost({
          type: 'CAPTURE_SCREENSHOT_RESULT',
          requestId: msg.requestId,
          success: true,
          mode: 'regions',
          regionStrategy: 'children',
          regions: regions,
          totalRegions: regions.length,
          rootSummary: {
            nodeId: node.id,
            name: node.name,
            dimensions: { width: node.width, height: node.height },
            childrenCount: node.children.length,
            capped: node.children.length > maxRegions,
          },
        });
        return;
      }

      // ---------- v1.9.5 MODE: regions (slices strategy) — NOT SUPPORTED YET ----------
      if (returnMode === 'regions' && regionStrategy === 'slices') {
        // Figma exportAsync does not support crop regions natively.
        // Fallback: return a warning + single full image export.
        fmcpPost({
          type: 'CAPTURE_SCREENSHOT_RESULT',
          requestId: msg.requestId,
          success: false,
          error: "regionStrategy='slices' not supported in v1.9.5. Use regionStrategy='children' or returnMode='summary'.",
        });
        return;
      }

      // ---------- DEFAULT: full single export (base64 or file — server post-processes) ----------
      if (!('exportAsync' in node)) {
        throw new Error('Node type ' + node.type + ' does not support export');
      }

      var bytes = await fmcpReadBudget(node.exportAsync(buildExportSettings()), FMCP_READ_BUDGETS.exportImage, 'exportAsync');
      var base64 = figma.base64Encode(bytes);
      var bounds = ('absoluteBoundingBox' in node) ? node.absoluteBoundingBox : null;

      console.log('🌉 [F-MCP ATezer Bridge v1.9.5] Screenshot captured:', bytes.length, 'bytes (' + format + ' @' + scale + 'x)');

      fmcpPost({
        type: 'CAPTURE_SCREENSHOT_RESULT',
        requestId: msg.requestId,
        success: true,
        mode: returnMode,  // 'file' or 'base64' (server post-processes 'file' mode)
        image: {
          base64: base64,
          format: format,
          scale: scale,
          jpegQuality: format === 'JPG' ? jpegQuality : null,
          byteLength: bytes.length,
          width: node.width,
          height: node.height,
          node: { id: node.id, name: node.name, type: node.type },
          bounds: bounds,
        }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Screenshot capture error:', errorMsg);
      fmcpPost({
        type: 'CAPTURE_SCREENSHOT_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      });
    }
  }

  // ============================================================================
  // BATCH_EXPORT_NODES - Export multiple nodes as SVG/PNG/JPG/PDF with base64
  // ============================================================================
  else if (msg.type === 'BATCH_EXPORT_NODES') {
    try {
      var nodeIds = msg.nodeIds || [];
      var format = (msg.format || 'PNG').toUpperCase();
      var scale = msg.scale || 2;
      var maxNodes = 50;

      if (nodeIds.length === 0) {
        throw new Error('nodeIds array is empty');
      }
      if (nodeIds.length > maxNodes) {
        nodeIds = nodeIds.slice(0, maxNodes);
      }

      // SVG-specific options
      var svgOptions = {};
      var isSvgString = format === 'SVG_STRING';
      if (format === 'SVG' || isSvgString) {
        svgOptions = {
          svgOutlineText: msg.svgOutlineText !== false,
          svgIdAttribute: !!msg.svgIncludeId,
          svgSimplifyStroke: !!msg.svgSimplifyStroke
        };
      }

      var exportPromises = nodeIds.map(function(nodeId) {
        return (async function() {
          try {
            var node = await fmcpNodeById(nodeId);
            if (!node) return { nodeId: nodeId, error: 'Node not found' };
            if (!('exportAsync' in node)) return { nodeId: nodeId, name: node.name, error: 'Node type ' + node.type + ' does not support export' };

            var settings = { format: format, constraint: { type: 'SCALE', value: scale } };
            if (format === 'SVG' || isSvgString) {
              settings = Object.assign({}, settings, svgOptions);
            }

            var bytes = await fmcpReadBudget(node.exportAsync(settings), FMCP_READ_BUDGETS.exportImage, 'exportAsync');
            if (isSvgString || typeof bytes === 'string') {
              // SVG_STRING resolves to TEXT, not bytes: return it as text (never through the base64 encoder).
              var svgText = String(bytes);
              return {
                nodeId: node.id,
                name: node.name,
                format: format,
                svg: svgText,
                byteLength: fmcpReadUtf8Length(svgText)
              };
            }
            var base64 = figma.base64Encode(bytes);

            return {
              nodeId: node.id,
              name: node.name,
              format: format,
              base64: base64,
              byteLength: bytes.length
            };
          } catch (e) {
            fmcpForgetExtra(e);
            return { nodeId: nodeId, error: e && e.message ? e.message : String(e) };
          }
        })();
      });

      var results = await Promise.all(exportPromises);

      var exportedBytes = 0;
      for (var xr = 0; xr < results.length; xr++) {
        if (results[xr] && typeof results[xr].base64 === 'string') exportedBytes += results[xr].base64.length;
        if (results[xr] && typeof results[xr].svg === 'string') exportedBytes += results[xr].svg.length;
      }
      if (exportedBytes > FMCP_READ_MAX_TRANSFER) {
        throw fmcpReadFail('Batch export is ' + exportedBytes + ' bytes, over the ' + FMCP_READ_MAX_TRANSFER + ' byte transfer limit. Not returned.', { tooLarge: true, sizeBytes: exportedBytes, limitBytes: FMCP_READ_MAX_TRANSFER });
      }

      fmcpPost({
        type: 'BATCH_EXPORT_NODES_RESULT',
        requestId: msg.requestId,
        success: true,
        data: { results: results }
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      var batchFail = {
        type: 'BATCH_EXPORT_NODES_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      };
      if (error && error.fmcpExtra && typeof error.fmcpExtra === 'object') {
        for (var bk in error.fmcpExtra) {
          if (Object.prototype.hasOwnProperty.call(error.fmcpExtra, bk) && bk !== 'type' && bk !== 'requestId' && bk !== 'success' && bk !== 'error') batchFail[bk] = error.fmcpExtra[bk];
        }
      }
      fmcpPost(batchFail);
    }
  }

  // ============================================================================
  // SET_INSTANCE_PROPERTIES - Update component properties on an instance
  // Uses instance.setProperties() to update TEXT, BOOLEAN, INSTANCE_SWAP, VARIANT
  // ============================================================================
  else if (msg.type === 'SET_INSTANCE_PROPERTIES') {
    var sipSkipped = [];
    var sipAmbiguous = [];
    try {
      console.log('🌉 [F-MCP ATezer Bridge] Setting instance properties on:', msg.nodeId);

      var node = await fmcpNodeById(msg.nodeId);
      if (!node) {
        throw new Error('Node not found: ' + msg.nodeId);
      }

      if (node.type !== 'INSTANCE') {
        throw new Error('Node must be an INSTANCE. Got: ' + node.type);
      }

      // Get current properties for reference
      var currentProps = node.componentProperties;
      console.log('🌉 [F-MCP ATezer Bridge] Current properties:', JSON.stringify(Object.keys(currentProps)));

      // Build the properties object
      // Note: TEXT, BOOLEAN, INSTANCE_SWAP properties use the format "PropertyName#nodeId"
      // VARIANT properties use just "PropertyName"
      var propsToSet = {};
      var propUpdates = msg.properties || {};

      for (var propName in propUpdates) {
        var newValue = propUpdates[propName];
        var resolvedProp = fmcpResolveInstanceProp(currentProps, propName);

        if (resolvedProp.key !== null) {
          propsToSet[resolvedProp.key] = newValue;
          console.log('🌉 [F-MCP ATezer Bridge] Setting property:', resolvedProp.key, '=', newValue);
          // Prefix match is first-match-wins (unchanged); report when it was a guess
          if (resolvedProp.matches.length > 1) {
            sipAmbiguous.push({ name: propName, used: resolvedProp.key, matches: resolvedProp.matches });
          }
        } else {
          console.warn('🌉 [F-MCP ATezer Bridge] Property not found:', propName, '- Available:', Object.keys(currentProps).join(', '));
          sipSkipped.push({ name: propName, reason: 'property not found', available: Object.keys(currentProps) });
        }
      }

      if (Object.keys(propsToSet).length === 0) {
        throw new Error('No valid properties to set. Available properties: ' + Object.keys(currentProps).join(', '));
      }

      // Apply the properties
      node.setProperties(propsToSet);

      // Get updated properties
      var updatedProps = node.componentProperties;

      console.log('🌉 [F-MCP ATezer Bridge] Instance properties updated');

      // Yanıt kurulurken senkron mainComponent throw ederse mutasyon uygulanmış
      // ama caller success:false görür (retry çifte set yapar) — async + guard.
      var respMc = null;
      try { respMc = await node.getMainComponentAsync(); } catch (e) { respMc = null; }

      var sipInstance = {
        id: node.id,
        name: node.name,
        componentId: respMc ? respMc.id : null,
        propertiesSet: Object.keys(propsToSet),
        currentProperties: Object.keys(updatedProps).reduce(function(acc, key) {
          acc[key] = {
            type: updatedProps[key].type,
            value: updatedProps[key].value
          };
          return acc;
        }, {})
      };
      // Honest results: additive optional fields; success semantics unchanged
      if (sipSkipped.length > 0) sipInstance.skipped = sipSkipped;
      if (sipAmbiguous.length > 0) sipInstance.ambiguous = sipAmbiguous;

      fmcpPost({
        type: 'SET_INSTANCE_PROPERTIES_RESULT',
        requestId: msg.requestId,
        success: true,
        instance: sipInstance
      });

    } catch (error) {
      var errorMsg = error && error.message ? error.message : String(error);
      console.error('🌉 [F-MCP ATezer Bridge] Set instance properties error:', errorMsg);
      var sipErrResp = {
        type: 'SET_INSTANCE_PROPERTIES_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errorMsg
      };
      if (sipSkipped.length > 0) sipErrResp.skipped = sipSkipped;
      if (sipAmbiguous.length > 0) sipErrResp.ambiguous = sipAmbiguous;
      fmcpPost(sipErrResp);
    }
  }

  // ============================================================================
  // GET_DOCUMENT_STRUCTURE - File tree without REST API (token-friendly)
  // ============================================================================
  else if (msg.type === 'GET_DOCUMENT_STRUCTURE') {
    try {
      await fmcpReadBudget(figma.loadAllPagesAsync(), FMCP_READ_BUDGETS.loadAllPages, 'loadAllPagesAsync', fmcpStampDeadline(msg));

      // v1.8.0: Use != null instead of || so depth=0 is preserved (|| would rewrite 0 to default).
      var depthReq = fmcpDepthRequest(msg);
      var depth = depthReq.depth;
      var depthClamped = depthReq.clamped;
      var verbosity = msg.verbosity || 'summary';
      var opts = {
        textRanges: msg.textRanges === true,
        verbosity: verbosity,
        includeLayout: msg.includeLayout === true,
        includeVisual: msg.includeVisual === true,
        includeTypography: msg.includeTypography === true,
        includeCodeReady: msg.includeCodeReady !== false,
        outputHint: msg.outputHint || null,
        truncationMarkers: msg.truncationMarkers === true,
        _cut: { nodes: 0 }
      };
      if (depthReq.deepRead) opts._budget = fmcpDeepBudget(msg);

      var document = {
        name: figma.root.name,
        id: figma.root.id,
        type: 'DOCUMENT',
        fileKey: figma.fileKey || null,
        children: figma.root.children ? (await Promise.all(figma.root.children.map(function(p) { return buildNodePayload(p, 1, depth, opts); }))).filter(Boolean) : []
      };

      fmcpPost({
        type: 'GET_DOCUMENT_STRUCTURE_RESULT',
        requestId: msg.requestId,
        success: true,
        data: fmcpWithDepthSummary(depthClamped
          ? { document: document, fileKey: figma.fileKey, fileName: figma.root.name, depthClamped: depthClamped }
          : { document: document, fileKey: figma.fileKey, fileName: figma.root.name }, opts, depth)
      });
    } catch (error) {
      var errMsg = error && error.message ? error.message : String(error);
      fmcpPost({
        type: 'GET_DOCUMENT_STRUCTURE_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errMsg
      });
    }
  }

  // ============================================================================
  // GET_NODE_CONTEXT - Subtree for one node with text content (token-efficient design context)
  // ============================================================================
  else if (msg.type === 'GET_NODE_CONTEXT') {
    try {
      var nodeId = msg.nodeId;
      if (!nodeId) {
        fmcpPost({
          type: 'GET_NODE_CONTEXT_RESULT',
          requestId: msg.requestId,
          success: false,
          error: 'nodeId is required'
        });
      } else {
        var targetNode = await fmcpNodeById(nodeId);
        if (!targetNode) {
          fmcpPost({
            type: 'GET_NODE_CONTEXT_RESULT',
            requestId: msg.requestId,
            success: false,
            error: 'Node not found: ' + nodeId
          });
        } else {
          // v1.8.0: Context-safe defaults — depth=1, verbosity="summary" (was depth=2, verbosity="standard").
          // Use != null instead of || so depth=0 is preserved.
          var depthReqNode = fmcpDepthRequest(msg);
          var depthNode = depthReqNode.depth;
          var depthClampedNode = depthReqNode.clamped;
          var verbosityNode = msg.verbosity || 'summary';
          var optsNode = {
            textRanges: msg.textRanges === true,
            verbosity: verbosityNode,
            includeLayout: msg.includeLayout === true,
            includeVisual: msg.includeVisual === true,
            includeTypography: msg.includeTypography === true,
            includeCodeReady: msg.includeCodeReady !== false,
            outputHint: msg.outputHint || null,
            truncationMarkers: msg.truncationMarkers === true,
            _cut: { nodes: 0 }
          };
          if (depthReqNode.deepRead) optsNode._budget = fmcpDeepBudget(msg);

          var nodeTree = await buildNodePayload(targetNode, 0, depthNode, optsNode);
          fmcpPost({
            type: 'GET_NODE_CONTEXT_RESULT',
            requestId: msg.requestId,
            success: true,
            data: fmcpWithDepthSummary(depthClampedNode
              ? { node: nodeTree, fileKey: figma.fileKey || null, fileName: figma.root.name, depthClamped: depthClampedNode }
              : { node: nodeTree, fileKey: figma.fileKey || null, fileName: figma.root.name }, optsNode, depthNode)
          });
        }
      }
    } catch (error) {
      var errMsg = error && error.message ? error.message : String(error);
      fmcpPost({
        type: 'GET_NODE_CONTEXT_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errMsg
      });
    }
  }

  // ============================================================================
  // GET_CONSOLE_LOGS - Plugin console buffer (no CDP)
  else if (msg.type === 'GET_CONSOLE_LOGS') {
    var limit = Math.min(Math.max(1, parseInt(msg.limit, 10) || 50), 200);
    var slice = __consoleLogBuffer.slice(-limit);
    fmcpPost({
      type: 'CONSOLE_LOGS_RESULT',
      requestId: msg.requestId,
      success: true,
      data: __consoleLogDropped > 0
        ? { logs: slice, total: __consoleLogBuffer.length, dropped: __consoleLogDropped }
        : { logs: slice, total: __consoleLogBuffer.length }
    });
  }
  else if (msg.type === 'CLEAR_CONSOLE') {
    __consoleLogBuffer.length = 0;
    __consoleLogDropped = 0;
    fmcpPost({
      type: 'CLEAR_CONSOLE_RESULT',
      requestId: msg.requestId,
      success: true
    });
  }

  // BATCH_CREATE_VARIABLES - Up to 100 variables, partial success
  else if (msg.type === 'BATCH_CREATE_VARIABLES') {
    var items = msg.items || [];
    if (items.length > 100) items = items.slice(0, 100);
    var created = [], failed = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      try {
        var coll = await figma.variables.getVariableCollectionByIdAsync(it.collectionId);
        if (!coll) throw new Error('Collection not found');
        var valuesByMode = {};
        if (it.modeId != null && it.value !== undefined) valuesByMode[it.modeId] = it.value;
        else if (it.valuesByMode) valuesByMode = it.valuesByMode;
        var v = figma.variables.createVariable(it.name, coll, it.resolvedType);
        if (Object.keys(valuesByMode).length) {
          var modeId = it.modeId || Object.keys(valuesByMode)[0];
          if (modeId) v.setValueForMode(modeId, valuesByMode[modeId]);
        }
        created.push({ name: it.name, id: v.id });
      } catch (e) {
        failed.push({ name: it.name, error: e.message || String(e) });
      }
    }
    fmcpPost({
      type: 'BATCH_CREATE_VARIABLES_RESULT',
      requestId: msg.requestId,
      success: true,
      data: { created, failed }
    });
  }

  // BATCH_UPDATE_VARIABLES - Up to 100 updates, partial success
  else if (msg.type === 'BATCH_UPDATE_VARIABLES') {
    var updates = msg.items || [];
    if (updates.length > 100) updates = updates.slice(0, 100);
    var updated = [], failed = [];
    for (var j = 0; j < updates.length; j++) {
      var u = updates[j];
      try {
        var variable = await figma.variables.getVariableByIdAsync(u.variableId);
        if (!variable) throw new Error('Variable not found');
        variable.setValueForMode(u.modeId, u.value);
        updated.push({ variableId: u.variableId });
      } catch (e) {
        failed.push({ variableId: u.variableId, error: e.message || String(e) });
      }
    }
    fmcpPost({
      type: 'BATCH_UPDATE_VARIABLES_RESULT',
      requestId: msg.requestId,
      success: true,
      data: { updated, failed }
    });
  }

  // SETUP_DESIGN_TOKENS - Atomic: collection + modes + variables; rollback on error
  else if (msg.type === 'SETUP_DESIGN_TOKENS') {
    var collectionName = msg.collectionName || 'Design Tokens';
    var modes = msg.modes || ['Default'];
    var tokens = msg.tokens || [];
    var createdVarIds = [];
    var collection = null;
    try {
      collection = figma.variables.createVariableCollection(collectionName);
      // İlk modu kullanıcının istediği isme yeniden adlandır ("Mode 1" → modes[0])
      collection.renameMode(collection.modes[0].modeId, modes[0]);
      // Ek modları ekle (indeks 1'den başla)
      if (modes.length > 1) {
        for (var m = 1; m < modes.length; m++) collection.addMode(modes[m]);
      }
      // Mode name → mode ID eşleme haritası oluştur
      var modeNameToId = {};
      for (var mi = 0; mi < collection.modes.length; mi++) {
        modeNameToId[collection.modes[mi].name] = collection.modes[mi].modeId;
      }
      var defaultModeId = collection.modes[0].modeId;
      for (var t = 0; t < tokens.length; t++) {
        var tok = tokens[t];
        var name = typeof tok === 'object' ? tok.name : String(tok);
        var type = (typeof tok === 'object' ? tok.type : null) || 'STRING';
        var values = (typeof tok === 'object' && tok.values) ? tok.values : (typeof tok === 'object' ? tok.value : undefined);
        var valsByMode = typeof values === 'object' && !Array.isArray(values) ? values : { [defaultModeId]: values };
        var variable = figma.variables.createVariable(name, collection, type);
        for (var mid in valsByMode) {
          // Mode name veya ham mode ID kabul et (geriye uyumlu)
          var resolvedModeId = modeNameToId[mid] || mid;
          var val = valsByMode[mid];
          // COLOR tipi için hex string → Figma RGB dönüşümü
          if (type === 'COLOR' && typeof val === 'string') {
            val = hexToFigmaRGB(val);
          }
          variable.setValueForMode(resolvedModeId, val);
        }
        createdVarIds.push(variable.id);
      }
      fmcpPost({
        type: 'SETUP_DESIGN_TOKENS_RESULT',
        requestId: msg.requestId,
        success: true,
        data: { collectionId: collection.id, collectionName: collection.name, variableIds: createdVarIds, modeCount: modes.length }
      });
    } catch (err) {
      if (collection) {
        for (var d = 0; d < createdVarIds.length; d++) {
          try {
            var vv = await figma.variables.getVariableByIdAsync(createdVarIds[d]);
            if (vv) vv.remove();
          } catch (ignore) {}
        }
        try { collection.remove(); } catch (ignore) {}
      }
      fmcpPost({
        type: 'SETUP_DESIGN_TOKENS_RESULT',
        requestId: msg.requestId,
        success: false,
        error: err.message || String(err)
      });
    }
  }

  // ARRANGE_COMPONENT_SET - combineAsVariants
  else if (msg.type === 'ARRANGE_COMPONENT_SET') {
    try {
      var nodeIds = msg.nodeIds || [];
      if (nodeIds.length < 2) {
        throw new Error('At least 2 component node IDs required');
      }
      var nodes = [];
      var parent = null;
      for (var n = 0; n < nodeIds.length; n++) {
        var nd = await fmcpNodeById(nodeIds[n]);
        if (!nd) throw new Error('Node not found: ' + nodeIds[n]);
        if (nd.type !== 'COMPONENT') throw new Error('Node is not a COMPONENT: ' + nodeIds[n]);
        nodes.push(nd);
        if (!parent) parent = nd.parent;
      }
      if (!parent || !parent.appendChild) throw new Error('Parent does not support children');
      var componentSet = figma.combineAsVariants(nodes, parent);
      fmcpPost({
        type: 'ARRANGE_COMPONENT_SET_RESULT',
        requestId: msg.requestId,
        success: true,
        data: { nodeId: componentSet.id, name: componentSet.name }
      });
    } catch (err) {
      fmcpPost({
        type: 'ARRANGE_COMPONENT_SET_RESULT',
        requestId: msg.requestId,
        success: false,
        error: err.message || String(err)
      });
    }
  }

  // GET_LOCAL_STYLES - Paint, text, effect styles without REST API
  // ============================================================================
  else if (msg.type === 'GET_LOCAL_STYLES') {
    try {
      var verbosity = msg.verbosity || 'summary';
      var paints = await figma.getLocalPaintStylesAsync();
      var texts = await figma.getLocalTextStylesAsync();
      var effects = await figma.getLocalEffectStylesAsync();

      function styleToSummary(s) {
        return { id: s.id, name: s.name };
      }
      // Full detail: every readable style field, read BY NAME (host objects only expose "id"
      // to Object.keys) and copied generically, so effect types the plugin has never heard of
      // (GLASS, NOISE, TEXTURE, SHADER ...) and fields we do not know about survive intact.
      var STYLE_FIELDS = [
        'type', 'key', 'remote', 'descriptionMarkdown',
        // PaintStyle / EffectStyle / GridStyle / CustomAnimationStyle payloads
        'paints', 'effects', 'layoutGrids', 'animationEntries',
        // TextStyle
        'fontName', 'fontSize', 'letterSpacing', 'lineHeight', 'textCase', 'textDecoration',
        'paragraphIndent', 'paragraphSpacing', 'listSpacing', 'leadingTrim', 'textWrapStyle',
        'hangingPunctuation', 'hangingList',
        // variable bindings (aliases per field / per array index)
        'boundVariables'
      ];
      function styleToFull(s) {
        var o = { id: s.id, name: s.name, description: fmcpRead(s, 'description') || '' };
        for (var fi = 0; fi < STYLE_FIELDS.length; fi++) {
          var fv = fmcpRead(s, STYLE_FIELDS[fi]);
          if (fv === undefined) continue;
          o[STYLE_FIELDS[fi]] = fmcpClone(fv);
        }
        var links = fmcpRead(s, 'documentationLinks');
        if (Array.isArray(links) && links.length > 0) o.documentationLinks = fmcpClone(links);
        return o;
      }

      var mapFn = verbosity === 'full' ? styleToFull : styleToSummary;

      var data = {
        paintStyles: paints.map(mapFn),
        textStyles: texts.map(mapFn),
        effectStyles: effects.map(mapFn)
      };
      // Grid and animation styles (additive keys; skipped when the host lacks the API).
      if (typeof figma.getLocalGridStylesAsync === 'function') {
        try {
          data.gridStyles = (await figma.getLocalGridStylesAsync()).map(mapFn);
        } catch (gridErr) {
          data.gridStylesError = gridErr && gridErr.message ? gridErr.message : String(gridErr);
        }
      }
      if (typeof figma.getLocalCustomAnimationStylesAsync === 'function') {
        try {
          data.customAnimationStyles = (await figma.getLocalCustomAnimationStylesAsync()).map(mapFn);
        } catch (animErr) {
          data.customAnimationStylesError = animErr && animErr.message ? animErr.message : String(animErr);
        }
      }

      fmcpPost({
        type: 'GET_LOCAL_STYLES_RESULT',
        requestId: msg.requestId,
        success: true,
        data: data
      });
    } catch (error) {
      var errMsg = error && error.message ? error.message : String(error);
      fmcpPost({
        type: 'GET_LOCAL_STYLES_RESULT',
        requestId: msg.requestId,
        success: false,
        error: errMsg
      });
    }
  }
  // Read-everything handlers (GET_NODE_JSON, GET_IMAGE_BYTES, GET_SELECTION, GET_ANNOTATIONS,
  // GET_DEV_RESOURCES, GET_MEASUREMENTS, GET_TEXT_SEGMENTS, GET_PLUGIN_DATA, GET_REACTIONS).
  else if (Object.prototype.hasOwnProperty.call(FMCP_READ_HANDLERS, msg.type)) {
    await fmcpRunReadHandler(msg);
  }
};

console.log('🌉 [F-MCP ATezer Bridge] Ready to handle component requests');
console.log('🌉 [F-MCP ATezer Bridge] Plugin will stay open until manually closed');

// Plugin stays open - no auto-close
// UI iframe remains accessible for Puppeteer to read data from window object
