// Domain: optional pi-telegram presentation adapter for the State Flow main-menu section.
//
// This is a leaf adapter. Core semantics, storage, and inference never depend on it; when
// pi-telegram is absent or its registry is not ready, registration fails open and retries.
var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { conciseDiagnostic, diagnosticText } from "./protocol.js";
import { modeName, parseModeName } from "./snapshot.js";
import { assertScopeRevisionVector, modeIndicator } from "./status.js";
import { yamlHeader } from "./presentation.js";
import { captureScopeSelection, DEFAULT_SCOPE_SELECTION } from "./selection.js";
export const STATE_FLOW_TELEGRAM_ID = "@llblab/pi-state-flow";
/** Resolve the package export or the compiled sibling-extension layout used in local development. */
export function stateFlowTelegramSectionSpecifiers(moduleUrl = import.meta.url) {
    return [
        "@llblab/pi-telegram/sections",
        new URL("../../../pi-telegram/dist/api/sections.js", moduleUrl).href,
    ];
}
/** Match the terminal's compact policy label without inspecting stored memory. */
export function formatStateFlowSectionLabel(snapshot) {
    const blocked = snapshot.availability?.inferenceBlocked ?? snapshot.inferenceBlocked ?? false;
    return `🌀 State: ${modeIndicator(snapshot.mode, snapshot.scopes ?? DEFAULT_SCOPE_SELECTION, blocked)}`;
}
export const STATE_FLOW_MODES = ["off", "passive", "active"];
const STATE_FLOW_MODE_LABELS = { off: "Off", passive: "Memory", active: "Flow" };
const STATE_FLOW_SELECTED_MARKERS = { off: "🟣", passive: "🟡", active: "🟢" };
function selectionKey(snapshot) {
    const scopes = telegramScopes(snapshot);
    return modeName(snapshot.mode) + "-" + DEFAULT_SCOPE_SELECTION.map(scope => Number(scopes.includes(scope))).join("");
}
function modeReceiptNotice(mode, result) {
    if (result.ok && [mode, modeName(mode)].some(name => result.message === `State: ${name}` || result.message === `State Flow ${name}` || result.message === `State Flow is already ${name}`))
        return undefined;
    return result.message;
}
function telegramScopes(snapshot) {
    return captureScopeSelection(snapshot.scopes === undefined ? DEFAULT_SCOPE_SELECTION : snapshot.scopes);
}
function availableInspection(scope, scopes) {
    return scope === "effective" ? scopes.length > 1 : scopes.includes(scope);
}
const SCOPE_NAMES = { global: "Global", cwd: "CWD", session: "Session" };
const STATE_FLOW_SCOPE_DESCRIPTIONS = {
    global: "this scope's own stored memory, shared across every project.",
    cwd: "this scope's own stored memory, shared by sessions in this directory.",
    session: "this scope's own stored memory, private to this session.",
};
function menuText(heading, ...lines) {
    return [heading, "", ...lines].join("\n");
}
/** Keep scope and mode changes separate from read-only inspection. */
export function buildStateFlowSectionView(snapshot, callbackData, page = "main") {
    const scopes = telegramScopes(snapshot);
    const inspected = [...scopes, ...(scopes.length > 1 ? ["effective"] : [])];
    const inspectionRows = [];
    for (const [index, scope] of inspected.entries()) {
        if (index % 2 === 0)
            inspectionRows.push([]);
        inspectionRows.at(-1).push({ text: STATE_FLOW_SCOPE_LABELS[scope], callback_data: callbackData("inspect", scope) });
    }
    const modeCell = (mode, selected, action) => ({
        text: `${mode === selected ? STATE_FLOW_SELECTED_MARKERS[mode] : "⚫️"} ${STATE_FLOW_MODE_LABELS[mode]}`,
        callback_data: action === "mode" ? callbackData(modeName(mode)) : callbackData("default", modeName(mode)),
    });
    // Help stays minimal: it explains consequences, not menu bookkeeping, and navigation is the transport's Back row.
    // Values follow the pi-telegram settings list shape; only the guidance is quoted, and the title names just this page.
    const helpEntry = (value, explanation) => `<code>-</code> <code>${value}</code>: ${explanation}`;
    // Stored, Effective and Projected stay distinct: only Projected prepares memory for the model, and it never
    // carries lazy bodies or the Passive response. Effective is composed operator state, not model participation.
    if (page === "help")
        return {
            text: menuText("<b>🌀 Help</b>", helpEntry("off", "no memory reaches the agent; saved memory is not read or deleted."), helpEntry("memory", "saved memory and the conversation both reach the agent."), helpEntry("flow", "each request starts from saved memory, not the finished conversation."), "", ...scopes.map(scope => helpEntry(scope, STATE_FLOW_SCOPE_DESCRIPTIONS[scope])), ...(scopes.length > 1 ? [helpEntry("effective", "those scopes together, including lazy bodies.")] : []), "", `<blockquote>${[
                "Stored: one scope's own memory, read by its own button, lazy bodies included.",
                ...(scopes.length > 1 ? ["Effective: selected scopes composed in order."] : []),
                "Projected: memory prepared for the model; lazy keys without bodies, Memory omits the response, Flow may include it, Off nothing.",
                ...(snapshot.canSelectScopes ? ["✓ and ○ pick any mix of scopes; memory is never moved."] : []),
                "A mode applies to this session.",
                ...(snapshot.defaultMode ? ["<code>default</code> sets the mode for new sessions."] : []),
            ].join("\n")}</blockquote>`),
            parseMode: "html",
        };
    // Table-style rows: an inert uppercase heading cell, then the three values it owns.
    const heading = (text, payload) => ({ text, callback_data: callbackData("noop", payload) });
    const rows = [[heading("STATE:", "state"), ...STATE_FLOW_MODES.map(mode => modeCell(mode, snapshot.mode, "mode"))]];
    const key = selectionKey(snapshot);
    if (snapshot.defaultMode)
        rows.push([heading("DEFAULT:", "default"), ...STATE_FLOW_MODES.map(mode => modeCell(mode, snapshot.defaultMode, "default"))]);
    if (snapshot.canSelectScopes)
        rows.push(DEFAULT_SCOPE_SELECTION.map(scope => ({
            text: `${scopes.includes(scope) ? "✓" : "○"} ${SCOPE_NAMES[scope]}`,
            callback_data: callbackData("scope", `${key}-${scope}`),
        })));
    const availability = snapshot.mode === "off" ? undefined : snapshot.availability;
    const issues = availability ? scopes.flatMap(scope => {
        const state = availability.owners[scope];
        return state === "unavailable" || state === "reset, not accepted" || state === "deferred" ? [`${SCOPE_NAMES[scope]}: ${state}`] : [];
    }) : [];
    // Selected scopes are legible on their own buttons, so the text carries no scope line.
    const warnings = [
        ...(snapshot.startPending ? ["Flow starts after the current run."] : []),
        ...(snapshot.mode === "active" && (availability?.inferenceBlocked ?? snapshot.inferenceBlocked)
            ? ["<b>Inference blocked:</b> Retry Flow or switch to Memory or Off."] : []),
        ...(issues.length ? [issues.join("; ")] : []),
        ...(availability?.effective === "unavailable" && scopes.length > 1 ? ["Effective memory unavailable."] : []),
    ];
    const status = `<b>🌀 State:</b> <code>${modeName(snapshot.mode)}</code>`;
    return {
        text: warnings.length ? menuText(status, ...warnings) : status,
        parseMode: "html",
        root: true,
        replyMarkup: { inline_keyboard: [
                ...rows,
                ...inspectionRows,
                [{ text: "ℹ️ Help", callback_data: callbackData("help") }],
            ] },
    };
}
const STATE_FLOW_SCOPE_LABELS = {
    global: `🌐 ${SCOPE_NAMES.global}`,
    cwd: `📂 ${SCOPE_NAMES.cwd}`,
    session: `💬 ${SCOPE_NAMES.session}`,
    effective: "🧬 Effective",
};
// Conservatively bound the serialized single-message payload, not each field independently.
const STATE_FLOW_TELEGRAM_RICH_MAX_CHARS = 32_768;
function previewRichJson(block, budget) {
    const notice = (line) => ({ type: "pre", text: `Truncated preview — omitted from line ${line}.` });
    // Reserve the block wrappers and enough digits for any line number before counting escaped text.
    let remaining = budget - JSON.stringify({ ...block, text: "" }).length - JSON.stringify(notice(block.text.length + 1)).length - 1;
    let lines = 0, end = 0;
    for (let start = 0; start < block.text.length; start = end + 1) {
        const newline = block.text.indexOf("\n", start);
        const nextEnd = newline === -1 ? block.text.length : newline;
        const separator = lines === 0 ? 0 : 2; // A literal newline serializes as two characters.
        if (nextEnd - start + separator > remaining)
            break;
        const cost = JSON.stringify(block.text.slice(start, nextEnd)).length - 2 + separator;
        if (cost > remaining)
            break;
        remaining -= cost;
        end = nextEnd;
        lines++;
    }
    return lines ? [{ ...block, text: block.text.slice(0, end) }, notice(lines + 1)] : [notice(1)];
}
export function renderStateFlowRichState(scope, revisions, state) {
    const fields = scope === "global" || scope === "cwd"
        ? ["intents", "strategy", "tactics", "artifacts", "lazy"]
        : ["intents", "strategy", "tactics", "artifacts", "response", "lazy"];
    const owners = scope === "effective" ? captureScopeSelection(Object.keys(revisions)) : [scope];
    const observedRevisions = Object.fromEntries(owners.map(owner => [owner, revisions[owner]]));
    assertScopeRevisionVector(observedRevisions, owners);
    const sections = fields.filter(field => state[field] !== undefined && state[field] !== "").map(field => {
        const json = { type: "pre", language: "json", text: JSON.stringify(state[field], null, 2) };
        const details = {
            type: "details", summary: { type: "code", text: field }, blocks: [],
        };
        return { details, json, size: JSON.stringify(json).length };
    });
    const message = {
        blocks: [
            { type: "pre", language: "yaml", text: yamlHeader({ scope, availability: "available", revisions: observedRevisions }, sections.length > 0) },
            ...sections.map(section => section.details),
        ],
        skip_entity_detection: true,
    };
    let remaining = STATE_FLOW_TELEGRAM_RICH_MAX_CHARS - JSON.stringify(message).length;
    // Allocate to smaller fields first, without changing the displayed field order. If the whole
    // snapshot fits, each next field fits its share; otherwise a large field cannot hide its neighbors.
    for (const [index, section] of sections.sort((a, b) => a.size - b.size).entries()) {
        const budget = Math.floor(remaining / (sections.length - index));
        section.details.blocks = section.size <= budget ? [section.json] : previewRichJson(section.json, budget);
        remaining -= JSON.stringify(section.details.blocks).length - 2; // The empty brackets were already budgeted.
    }
    return message;
}
function isStateFlowTelegramScope(value) {
    return value === "global" || value === "cwd" || value === "session" || value === "effective";
}
function buildStateFlowTelegramSection(port, isActive) {
    let interaction = 0;
    return {
        id: STATE_FLOW_TELEGRAM_ID,
        label: "🌀 State",
        getLabel: () => formatStateFlowSectionLabel(port.snapshot()),
        render: (ctx) => buildStateFlowSectionView(port.snapshot(), (action, payload) => ctx.callbackData(action, payload)),
        handleCallback: async (ctx) => {
            // Keyboards sent by earlier versions can still ask for back/start/stop/refresh/cancel.
            // They only re-render or withdraw a deferral and never change a mode.
            const legacy = ctx.action === "start" || ctx.action === "stop" || ctx.action === "cancel" || ctx.action === "refresh";
            // "open" is the section root, matching the transport's own back target.
            const home = ctx.action === "open" || ctx.action === "back";
            // 4.0.2 opened a default submenu; the current menu cycles one button instead.
            const retiredDefault = ctx.action === "defaults";
            const requested = parseModeName(ctx.action);
            const page = ctx.action === "help" ? "help" : "main";
            if (!isActive())
                return "pass";
            if (page === "main" && !home && !retiredDefault && !requested && ctx.action !== "default" && ctx.action !== "scope" && ctx.action !== "noop" && !legacy && ctx.action !== "show-state" && ctx.action !== "inspect")
                return "pass";
            const request = ++interaction;
            let notice;
            let acknowledged = false;
            try {
                // Row headings are labels, not controls: acknowledge and render nothing.
                if (ctx.action === "noop") {
                    await ctx.answerCallback();
                    return "handled";
                }
                if (ctx.action === "inspect") {
                    if (!isStateFlowTelegramScope(ctx.payload))
                        throw new Error("Unknown State Flow scope");
                    const scopes = telegramScopes(port.snapshot());
                    if (!availableInspection(ctx.payload, scopes))
                        throw new Error(ctx.payload === "effective"
                            ? "Effective requires at least two participating scopes; inspect the single owner instead"
                            : `State Flow ${ctx.payload} scope is excluded from this menu`);
                    const checkSelection = () => {
                        if (telegramScopes(port.snapshot()).join(" ") !== scopes.join(" "))
                            throw new Error("State Flow inspection selection changed; select the scope again");
                    };
                    let observation;
                    if ("inspect" in port) {
                        await ctx.answerCallback("Reading State Flow memory");
                        acknowledged = true;
                        checkSelection();
                        observation = await port.inspect(ctx.payload);
                    }
                    else {
                        const state = port.state(ctx.payload);
                        const live = port.snapshot();
                        observation = { state, revisions: port.revisions?.() ?? live.revisions ?? { global: live.step, cwd: live.step, session: live.step } };
                    }
                    observation.signal?.throwIfAborted();
                    checkSelection();
                    if (request !== interaction || !isActive())
                        return "handled";
                    const revisions = ctx.payload === "effective"
                        ? Object.fromEntries(scopes.filter(scope => Object.hasOwn(observation.revisions, scope)).map(scope => [scope, observation.revisions[scope]]))
                        : observation.revisions;
                    await ctx.openRich(renderStateFlowRichState(ctx.payload, revisions, observation.state));
                    if (!acknowledged)
                        await ctx.answerCallback();
                    return "handled";
                }
                const mode = requested !== "active" || port.canStartNow() ? requested : undefined;
                if (retiredDefault) {
                    notice = "Tap Default in the menu, or use /state-default off|memory|flow";
                }
                else if (ctx.action === "default") {
                    const current = port.snapshot().defaultMode;
                    const next = parseModeName(ctx.payload);
                    if (!current || !next || !port.selectDefault)
                        throw new Error("Invalid or outdated default; use the refreshed menu");
                    if (next !== current)
                        await port.selectDefault(next);
                    notice = `New sessions: ${STATE_FLOW_MODE_LABELS[next]}`;
                }
                else if (ctx.action === "scope") {
                    const live = port.snapshot();
                    const key = selectionKey(live);
                    const scope = DEFAULT_SCOPE_SELECTION.find(owner => ctx.payload === `${key}-${owner}`);
                    if (!scope || !live.canSelectScopes || !port.selectScopes)
                        throw new Error("Scope selection changed; use the refreshed menu");
                    const scopes = telegramScopes(live);
                    const next = scopes.includes(scope) ? scopes.filter(owner => owner !== scope) : [...scopes, scope];
                    if (!next.length)
                        throw new Error("Keep at least one scope");
                    acknowledged = true;
                    const [, result] = await Promise.all([ctx.answerCallback("Updating session scopes"), port.selectScopes(captureScopeSelection(next))]);
                    if (result.signal?.aborted)
                        return "handled";
                    notice = modeReceiptNotice(live.mode, result);
                }
                else if (mode) {
                    if ("inspect" in port) {
                        acknowledged = true;
                        // Apply the control immediately and acknowledge in parallel; neither promise can reject unobserved.
                        const [, result] = await Promise.all([
                            ctx.answerCallback(`Switching to ${STATE_FLOW_MODE_LABELS[mode]}`),
                            Promise.resolve().then(() => port.select(mode)),
                        ]);
                        if (result.signal?.aborted)
                            return "handled";
                        notice = modeReceiptNotice(mode, result);
                    }
                    else
                        notice = modeReceiptNotice(mode, port.select(mode));
                }
                else if (requested === "active") {
                    port.deferStart();
                    notice = "Flow starts after the current run";
                }
                else if (ctx.action === "cancel") {
                    port.cancelStart();
                    notice = "Pending start cancelled";
                }
            }
            catch (error) {
                notice = diagnosticText(error);
            }
            if (request !== interaction || !isActive())
                return "handled";
            const summary = notice === undefined ? undefined : conciseDiagnostic(notice, 200);
            const view = buildStateFlowSectionView(port.snapshot(), (action, payload) => ctx.callbackData(action, payload), page);
            if (acknowledged && summary !== undefined) {
                // Callback queries can expire during storage waits; retain errors in the existing menu instead.
                view.text += `\n\n${summary.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}`;
            }
            else if (!acknowledged) {
                await ctx.answerCallback(summary);
                if (request !== interaction || !isActive())
                    return "handled";
            }
            await ctx.edit(view);
            return "handled";
        },
    };
}
async function importTelegramModule(specifiers, guard) {
    for (const specifier of specifiers) {
        try {
            const imported = await import(__rewriteRelativeImportExtension(specifier));
            if (guard(imported))
                return imported;
        }
        catch {
            // pi-telegram is optional; its absence only disables the Telegram surface.
        }
    }
    return undefined;
}
/** Default loader; injectable so tests and embedded hosts can control transport presence. */
export async function loadStateFlowTelegramModules() {
    const sections = await importTelegramModule(stateFlowTelegramSectionSpecifiers(), (module) => typeof module?.registerTelegramSection === "function");
    return { ...(sections === undefined ? {} : { sections }) };
}
export function createStateFlowTelegramAdapter(options) {
    const load = options.load ?? loadStateFlowTelegramModules;
    let generation = 0;
    let sectionRegistered = false;
    let registration;
    const disposers = [];
    const register = async () => {
        const epoch = generation;
        let modules;
        try {
            modules = await load();
        }
        catch {
            return false;
        }
        // A shutdown during loading must not leave a registration behind.
        if (epoch !== generation)
            return false;
        if (!sectionRegistered && modules.sections) {
            try {
                const dispose = modules.sections.registerTelegramSection(buildStateFlowTelegramSection(options.port, () => epoch === generation));
                if (epoch === generation) {
                    disposers.push(dispose);
                    sectionRegistered = true;
                }
                else {
                    dispose();
                }
            }
            catch {
                // Registry not initialized yet; the next ensure retries.
            }
        }
        return sectionRegistered;
    };
    return {
        async ensure() {
            if (sectionRegistered)
                return true;
            registration ??= register().finally(() => {
                registration = undefined;
            });
            return registration;
        },
        dispose() {
            generation += 1;
            for (const dispose of disposers.splice(0)) {
                try {
                    dispose();
                }
                catch {
                    // Disposal is best-effort; pi-telegram owns its registry lifetime.
                }
            }
            sectionRegistered = false;
        },
    };
}
