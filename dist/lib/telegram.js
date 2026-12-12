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
import { assertScopeRevisionVector, memoryAvailabilityLines, modeIndicator } from "./status.js";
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
const STATE_FLOW_SCOPE_DESCRIPTIONS = {
    global: "memory shared across projects and sessions.",
    cwd: "memory shared by sessions in this directory.",
    session: "private memory for this session, kept on resume.",
};
/** Keep scope and mode changes separate from read-only inspection. */
export function buildStateFlowSectionView(snapshot, callbackData) {
    const scopes = telegramScopes(snapshot);
    const inspected = [...scopes, ...(scopes.length > 1 ? ["effective"] : [])];
    const inspectionRows = [];
    for (const [index, scope] of inspected.entries()) {
        if (index % 2 === 0)
            inspectionRows.push([]);
        inspectionRows.at(-1).push({ text: STATE_FLOW_SCOPE_LABELS[scope], callback_data: callbackData("inspect", scope) });
    }
    const modes = (selected, defaults = false) => STATE_FLOW_MODES.map(mode => ({
        text: `${snapshot.defaultMode ? (defaults ? "② " : "① ") : ""}${mode === selected ? STATE_FLOW_SELECTED_MARKERS[mode] : "⚫️"} ${STATE_FLOW_MODE_LABELS[mode]}`,
        callback_data: defaults ? callbackData("default", `${modeName(selected)}-${modeName(mode)}`) : callbackData(modeName(mode)),
    }));
    const rows = [modes(snapshot.mode)];
    const key = selectionKey(snapshot);
    if (snapshot.defaultMode)
        rows.push(modes(snapshot.defaultMode, true));
    if (snapshot.canSelectScopes)
        rows.push(DEFAULT_SCOPE_SELECTION.map(scope => ({
            text: `${scopes.includes(scope) ? "✓" : "○"} ${STATE_FLOW_SCOPE_LABELS[scope].split(" ")[1]}`,
            callback_data: callbackData("scope", `${key}-${scope}`),
        })));
    return {
        text: [
            `<b>🌀 State:</b> <code>${modeName(snapshot.mode)}</code>`,
            ...(snapshot.mode === "active" && (snapshot.availability?.inferenceBlocked ?? snapshot.inferenceBlocked) ? [
                "",
                "<b>Inference blocked:</b> Flow memory restoration failed. Select Flow to accept current session memory, or Memory/Off to permit native context.",
            ] : []),
            "",
            "<b>Off</b> · Chat without memory. Saved data stays intact.",
            `<b>Memory</b> · Chat history and memory tools. Available memory from the selected ${scopes.length === 1 ? "scope" : "scopes"} enters context.`,
            "<b>Flow</b> · Start each request from saved state instead of the full chat.",
            "",
            `<b>① This session</b> · ${STATE_FLOW_MODE_LABELS[snapshot.mode]}`,
            ...(snapshot.defaultMode ? [`<b>② New sessions</b> · ${STATE_FLOW_MODE_LABELS[snapshot.defaultMode]}`] : []),
            ...(snapshot.canSelectScopes ? ["<b>Session scopes</b> · Tap to toggle. Keep at least one."] : []),
            ...(snapshot.startPending ? ["Flow starts after the current run."] : []),
            "",
            ...(snapshot.availability && snapshot.mode !== "off" ? [...memoryAvailabilityLines(snapshot.availability), ""] : []),
            "<b>Inspect participating memory</b> — view available stored state even in Off:",
            ...scopes.map(scope => `<code>-</code> <code>${scope}</code>: ${STATE_FLOW_SCOPE_DESCRIPTIONS[scope]}`),
            ...(scopes.length > 1
                ? ["<code>-</code> <code>effective</code>: merged state of the selected scopes in order from the general to the specific."]
                : []),
        ].join("\n"),
        parseMode: "html",
        replyMarkup: { inline_keyboard: [
                ...rows,
                ...inspectionRows,
            ] },
    };
}
const STATE_FLOW_SCOPE_LABELS = {
    global: "🌐 Global",
    cwd: "📂 CWD",
    session: "💬 Session",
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
            // Keyboards sent by earlier versions re-render (start/stop/refresh) or withdraw deferral (cancel); they change no mode.
            const legacy = ctx.action === "start" || ctx.action === "stop" || ctx.action === "cancel" || ctx.action === "refresh";
            const requested = parseModeName(ctx.action);
            if (!isActive())
                return "pass";
            if (!requested && ctx.action !== "default" && ctx.action !== "scope" && !legacy && ctx.action !== "show-state" && ctx.action !== "inspect" && ctx.action !== "back")
                return "pass";
            const request = ++interaction;
            let notice;
            let acknowledged = false;
            try {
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
                if (ctx.action === "default") {
                    const current = port.snapshot().defaultMode;
                    const next = current && STATE_FLOW_MODES.find(item => ctx.payload === `${modeName(current)}-${modeName(item)}`);
                    if (!next || !port.selectDefault)
                        throw new Error("Invalid or outdated default; use the refreshed menu");
                    await port.selectDefault(next);
                    notice = `New sessions: ${STATE_FLOW_MODE_LABELS[next]}. Current session unchanged.`;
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
            const view = buildStateFlowSectionView(port.snapshot(), (action, payload) => ctx.callbackData(action, payload));
            if (acknowledged && summary !== undefined) {
                // Callback queries can expire during storage waits; retain errors in the existing menu instead.
                view.text += `\n\n${summary.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}`;
            }
            else if (!acknowledged)
                await ctx.answerCallback(summary);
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
