"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const keystrokeHelpers_1 = require("../utils/keystrokeHelpers");
const apiResponse_1 = require("../utils/apiResponse");
const textReview_1 = require("../utils/textReview");
const supabaseClient_1 = __importDefault(require("../supabaseClient"));
const accessControl_1 = require("../utils/accessControl");
const router = express_1.default.Router();
function extractTextFromSlice(nodes) {
    let text = '';
    for (const node of nodes) {
        if (typeof node.text === 'string')
            text += node.text;
        else if (node.type === 'hardBreak')
            text += '\n';
        else if (Array.isArray(node.content)) {
            if (text && ['paragraph', 'heading', 'listItem'].includes(node.type))
                text += '\n';
            text += extractTextFromSlice(node.content);
        }
    }
    return text;
}
function calculateWpm(chars, durationMs) {
    if (durationMs <= 0)
        return 0;
    const minutes = durationMs / 60000;
    const words = chars / 5;
    return Math.round(words / minutes);
}
/**
 * Calculates a statistical Cognitive Pause Score (0-100).
 * Authentic human writing exhibits variable pause distributions reflecting cognitive
 * planning, lexical retrieval, and sentence boundary pauses.
 * Robotic typing or automated injection typically has near-zero pauses or uniform pauses.
 */
function calculateCognitivePauseScore(pauses, totalBursts) {
    if (totalBursts <= 1 || pauses.length === 0) {
        return 80; // Insufficient data to penalize
    }
    const validPauses = pauses.filter(p => p > 300); // Filter out micro-keystroke latencies
    if (validPauses.length === 0) {
        return 30; // Suspicious: continuous stream with no cognitive pauses
    }
    const mean = validPauses.reduce((a, b) => a + b, 0) / validPauses.length;
    const variance = validPauses.reduce((acc, p) => acc + Math.pow(p - mean, 2), 0) / validPauses.length;
    const stdDev = Math.sqrt(variance);
    const coefficientOfVariation = mean > 0 ? stdDev / mean : 0;
    // Natural human writing typically has CV between 0.45 and 1.8
    if (coefficientOfVariation < 0.20 && validPauses.length >= 4) {
        return 25; // Synthetic/robotic cadence with identical pause intervals
    }
    else if (coefficientOfVariation < 0.35) {
        return 55;
    }
    else if (coefficientOfVariation >= 0.45 && coefficientOfVariation <= 2.0) {
        return 95; // Highly natural human pause distribution
    }
    else {
        return 85;
    }
}
/**
 * Core analysis engine that computes behavioral telemetry and optional LLM text inspection.
 */
const ANALYSIS_MODEL_VERSION = 'overview-analysis-v5';
async function refreshPolicyContext(result, assignmentId) {
    const { data: assignment, error: assignmentError } = await supabaseClient_1.default
        .from('assignments')
        .select('teacher_id, ai_policy')
        .eq('id', assignmentId)
        .single();
    if (assignmentError || !assignment)
        throw new Error('Assignment policy is unavailable.');
    const { data: settings } = await supabaseClient_1.default
        .from('teacher_settings')
        .select('flag_threshold')
        .eq('teacher_id', assignment.teacher_id)
        .maybeSingle();
    const threshold = settings?.flag_threshold ?? 70;
    const aiPolicy = assignment.ai_policy ?? null;
    const limitations = (result.limitations ?? []).filter(item => !item.startsWith('This assignment allows AI use;'));
    if (aiPolicy === 'allowed')
        limitations.push('This assignment allows AI use; a high AI-use score is not a policy violation.');
    return {
        ...result,
        limitations,
        policyContext: {
            aiPolicy,
            threshold,
            reviewRecommended: aiPolicy !== 'allowed' && result.aiLikelihood >= threshold && result.confidence !== 'low'
        }
    };
}
async function runAnalysisEngine(submissionId, forceDeep = false) {
    const { data: subData, error: subError } = await supabaseClient_1.default
        .from('submissions')
        .select('id, student_id, assignment_id, final_text, status, analysis_data, submission_version, analysis_revision, analysis_model_version')
        .eq('id', submissionId)
        .single();
    if (subError || !subData) {
        throw new Error('Submission not found.');
    }
    const currentCache = subData.analysis_revision === (subData.submission_version ?? 0) &&
        subData.analysis_model_version === ANALYSIS_MODEL_VERSION ? subData.analysis_data : undefined;
    if (currentCache && (!forceDeep || (currentCache.hasDeepAnalysis && currentCache.hasDocumentAnalysis))) {
        return refreshPolicyContext(currentCache, subData.assignment_id);
    }
    const events = await (0, keystrokeHelpers_1.fetchAndFlattenKeystrokes)(submissionId);
    if (events.length === 0) {
        throw new Error('INSUFFICIENT_EVIDENCE: No writing-process events have been recorded.');
    }
    // 1. Telemetry Aggregator (Burst Segmentation)
    const bursts = [];
    let currentBurst;
    let lastEditTime = 0;
    let totalTabSwitches = 0;
    let totalPasteEvents = 0;
    let pastedChars = 0;
    let editCount = 0;
    let away = false;
    let recentFocusChange = 0;
    const interBurstPauses = [];
    for (const [i, ev] of events.entries()) {
        if (ev.type === 'window') {
            if (ev.action === 'blur' && !away) {
                totalTabSwitches++;
                recentFocusChange = ev.timestamp;
                away = true;
            }
            else if (ev.action === 'focus' && away) {
                recentFocusChange = ev.timestamp;
                away = false;
            }
            continue;
        }
        const step = ev.stepJSON;
        let from, to, inserted;
        if (ev.type === 'step' && (step?.stepType === 'replace' || step?.stepType === 'replaceAround')) {
            from = step.from;
            to = step.to;
            inserted = Array.isArray(step.slice?.content) ? extractTextFromSlice(step.slice.content) : '';
        }
        else if (['insert', 'delete', 'paste'].includes(ev.type)) {
            from = Number(ev.position) + 1;
            to = from + (ev.type === 'delete' ? Math.max(0, Number(ev.length) || 0) : 0);
            inserted = ev.type !== 'delete' && typeof ev.content === 'string' ? ev.content : '';
        }
        else
            continue;
        if (!Number.isFinite(from) || !Number.isFinite(to))
            continue;
        const deleted = Math.max(0, to - from);
        if (!inserted.length && !deleted)
            continue;
        editCount++;
        const ts = ev.timestamp;
        const pause = editCount === 1 ? 0 : Math.max(0, ts - lastEditTime);
        const afterFocusLoss = recentFocusChange > 0 && ts >= recentFocusChange && ts - recentFocusChange <= 15000;
        recentFocusChange = 0;
        away = false;
        const inferredPaste = inserted.length > 80 && !deleted && (pause < 500 || inserted.length / (pause / 1000) > 30);
        const paste = ev.type === 'paste' || ev.inputType === 'paste' || inferredPaste;
        if (paste) {
            totalPasteEvents++;
            pastedChars += inserted.length;
        }
        if (pause > 2000)
            interBurstPauses.push(pause);
        // A burst holds contiguous edits. Apply replacements within its current text
        // so deleted or corrected words do not become language-model evidence.
        if (!currentBurst || pause > 2000 || afterFocusLoss || from < currentBurst.docPosFrom ||
            from > currentBurst.docPosTo || to > currentBurst.docPosTo) {
            currentBurst = {
                id: `burst_${i}`, startIndex: i, endIndex: i, textProduced: '',
                docPosFrom: from, docPosTo: from, durationMs: 0, charCount: 0, deletionCount: 0,
                pauseBeforeMs: pause, precededByTabSwitch: afterFocusLoss, isLargePaste: false, wpm: 0
            };
            bursts.push(currentBurst);
        }
        const offset = from - currentBurst.docPosFrom;
        const previous = currentBurst.textProduced;
        currentBurst.textProduced = previous.slice(0, offset) + inserted + previous.slice(offset + deleted);
        currentBurst.docPosTo = currentBurst.docPosFrom + currentBurst.textProduced.length;
        currentBurst.endIndex = i;
        currentBurst.charCount += inserted.length;
        currentBurst.deletionCount += deleted;
        currentBurst.isLargePaste ||= paste;
        currentBurst.durationMs = Math.max(0, ts - events[currentBurst.startIndex].timestamp);
        currentBurst.wpm = calculateWpm(currentBurst.charCount, currentBurst.durationMs);
        lastEditTime = ts;
    }
    if (!editCount)
        throw new Error('INSUFFICIENT_EVIDENCE: No text edits were recorded.');
    // 2. Behavioral Metrics Calculation
    const totalChars = bursts.reduce((acc, b) => acc + b.charCount, 0);
    const totalDeletes = bursts.reduce((acc, b) => acc + b.deletionCount, 0);
    const revisionRatio = totalChars === 0 ? 0 : Math.min(1, totalDeletes / totalChars);
    let revisionScore = 0;
    if (revisionRatio >= 0.06 && revisionRatio <= 0.35) {
        revisionScore = 100;
    }
    else if (revisionRatio < 0.06) {
        revisionScore = Math.round((revisionRatio / 0.06) * 100);
    }
    else {
        revisionScore = 50;
    }
    const wpms = bursts.filter(b => b.durationMs > 1000).map(b => b.wpm);
    const avgWpm = wpms.length ? Math.round(wpms.reduce((a, b) => a + b, 0) / wpms.length) : 0;
    let varianceScore = 100;
    if (wpms.length > 5) {
        const variance = wpms.reduce((acc, w) => acc + Math.pow(w - avgWpm, 2), 0) / wpms.length;
        const stdDev = Math.sqrt(variance);
        if (stdDev < 5 && avgWpm > 50) {
            varianceScore = 20; // Unnaturally constant speed
        }
        else {
            varianceScore = Math.min(100, Math.round((stdDev / 15) * 100));
        }
    }
    const pasteRatio = totalChars === 0 ? 0 : pastedChars / totalChars;
    let pasteScore = 100;
    if (pasteRatio > 0) {
        pasteScore = Math.max(0, Math.round(100 - (pasteRatio * 200)));
    }
    const suspiciousTabs = bursts.filter(b => b.precededByTabSwitch && (b.isLargePaste || b.wpm > 80)).length;
    let tabScore = 100;
    if (suspiciousTabs > 0) {
        tabScore = Math.max(0, 100 - (suspiciousTabs * 25));
    }
    const pauseScore = calculateCognitivePauseScore(interBurstPauses, bursts.length);
    const behavioralOverall = Math.round((revisionScore * 0.25) +
        (varianceScore * 0.20) +
        (pauseScore * 0.20) +
        (pasteScore * 0.20) +
        (tabScore * 0.15));
    let behavioralVerdict = 'authentic';
    if (behavioralOverall < 40)
        behavioralVerdict = 'highly_suspicious';
    else if (behavioralOverall < 70)
        behavioralVerdict = 'suspicious';
    const behavioralScore = {
        overall: behavioralOverall,
        revisionRatio: Math.round(revisionScore),
        burstSpeedVariance: Math.round(varianceScore),
        cognitivePausePattern: Math.round(pauseScore),
        pasteVolumeRatio: Math.round(pasteScore),
        tabSwitchCorrelation: Math.round(tabScore),
        verdict: behavioralVerdict
    };
    // 3. Behavioral AI Risk Component (0-100)
    // How much do the typing dynamics alone point toward AI or external pasting?
    const pasteRisk = Math.min(100, Math.round(pasteRatio * 160));
    const tabRisk = Math.min(100, suspiciousTabs * 30);
    const revisionDeficitRisk = revisionScore < 40 ? Math.round((40 - revisionScore) * 2) : 0;
    const roboticVarianceRisk = varianceScore < 40 ? Math.round((40 - varianceScore) * 1.5) : 0;
    const pauseDeficitRisk = pauseScore < 50 ? Math.round((50 - pauseScore) * 1.2) : 0;
    let behavioralAiRisk = Math.round((pasteRisk * 0.40) +
        (tabRisk * 0.25) +
        (revisionDeficitRisk * 0.15) +
        (roboticVarianceRisk * 0.10) +
        (pauseDeficitRisk * 0.10));
    // A large paste proves an insertion, not the origin of the inserted text.
    // Keep process-only concern below the high-risk band until independent evidence exists.
    behavioralAiRisk = Math.min(55, behavioralAiRisk);
    const sessionStats = {
        totalWritingTimeMs: events.length > 0 ? (events[events.length - 1].timestamp - events[0].timestamp) : 0,
        totalTabSwitches,
        totalPasteEvents,
        totalBursts: bursts.length,
        averageWpm: avgWpm,
        totalWordsTyped: Math.round(totalChars / 5),
        totalWordsDeleted: Math.round(totalDeletes / 5)
    };
    const finalText = subData.final_text || '';
    const wordCount = finalText.trim().split(/\s+/).filter(Boolean).length;
    const { segments, document: documentForensics, segmentScore: textAiScore, textChecks } = await (0, textReview_1.reviewWriting)(bursts, finalText, wordCount, forceDeep, currentCache);
    const hasDeepAnalysis = Boolean(segments?.length);
    const hasDocumentAnalysis = Boolean(documentForensics);
    const documentTextAiScore = documentForensics?.score ?? 0;
    // 6. Three-Pillar Unified AI Likelihood Score
    //
    // Pillar 1: Behavioral telemetry (pastes, tabs, speed, pauses, revisions)
    //
    // Pillar 2: Segment-level language review with writing-process context
    //
    // Pillar 3: Full-document language review (weak and telemetry-independent)
    let aiLikelihood;
    if (hasDocumentAnalysis && hasDeepAnalysis) {
        // All three pillars available: full triangulation
        // Weight the document-level analysis most heavily since it catches the blind spot
        aiLikelihood = Math.round((behavioralAiRisk * 0.25) +
            (textAiScore * 0.30) +
            (documentTextAiScore * 0.45));
    }
    else if (hasDocumentAnalysis) {
        // Document analysis available but no segment analysis
        aiLikelihood = Math.round((behavioralAiRisk * 0.35) +
            (documentTextAiScore * 0.65));
    }
    else if (hasDeepAnalysis) {
        // Segment analysis available but no document analysis
        aiLikelihood = Math.round((behavioralAiRisk * 0.40) +
            (textAiScore * 0.60));
    }
    else {
        // Behavioral telemetry only (fast heuristic for batch/quick analysis)
        aiLikelihood = behavioralAiRisk;
    }
    aiLikelihood = Math.max(0, Math.min(100, aiLikelihood));
    if (editCount < 20 || wordCount < 40) {
        aiLikelihood = Math.min(aiLikelihood, 55);
    }
    // 7. Verdict Classification
    let aiLikelihoodVerdict = 'clean';
    if (aiLikelihood >= 80)
        aiLikelihoodVerdict = 'critical';
    else if (aiLikelihood >= 60)
        aiLikelihoodVerdict = 'high_risk';
    else if (aiLikelihood >= 35)
        aiLikelihoodVerdict = 'moderate_risk';
    else if (aiLikelihood >= 15)
        aiLikelihoodVerdict = 'low_risk';
    else
        aiLikelihoodVerdict = 'clean';
    const hasText = hasDocumentAnalysis || hasDeepAnalysis;
    const aiLikelihoodSummary = hasText
        ? 'The review combines recorded edits with the available text assessments.'
        : 'This score uses recorded edits and focus changes. Text assessment unavailable.';
    const { data: assignment } = await supabaseClient_1.default
        .from('assignments')
        .select('teacher_id, ai_policy')
        .eq('id', subData.assignment_id)
        .single();
    const { data: settings } = assignment ? await supabaseClient_1.default
        .from('teacher_settings')
        .select('flag_threshold')
        .eq('teacher_id', assignment.teacher_id)
        .maybeSingle() : { data: null };
    const threshold = settings?.flag_threshold ?? 70;
    const aiPolicy = assignment?.ai_policy ?? null;
    const limitations = [];
    if (editCount < 20 || wordCount < 40)
        limitations.push('Limited writing activity or a short essay reduces confidence.');
    if (aiPolicy === 'allowed')
        limitations.push('This assignment allows AI use; review the permitted use before taking action.');
    const confidence = editCount < 20 || wordCount < 40 || !hasText || documentForensics?.confidence === 'low' ? 'low' :
        hasDocumentAnalysis && hasDeepAnalysis && wordCount >= 120 && documentForensics?.confidence === 'high' ? 'high' : 'medium';
    const reviewRecommended = aiPolicy !== 'allowed' && aiLikelihood >= threshold && confidence !== 'low';
    const result = {
        aiLikelihood,
        aiLikelihoodVerdict,
        aiLikelihoodSummary,
        hasDeepAnalysis,
        hasDocumentAnalysis,
        assessmentStatus: hasDocumentAnalysis && hasDeepAnalysis ? 'complete' : hasText ? 'partial' : 'behavioral_only',
        textChecks,
        confidence,
        limitations,
        policyContext: { aiPolicy, reviewRecommended, threshold },
        scoringBreakdown: {
            behavioralRisk: behavioralAiRisk,
            segmentTextScore: textAiScore,
            documentTextScore: documentTextAiScore
        },
        textForensics: documentForensics,
        behavioralScore,
        segments,
        sessionStats
    };
    // Concurrent quick or partial requests must not replace a more complete assessment.
    let write = supabaseClient_1.default.from('submissions').update({
        ai_score: aiLikelihood, analysis_data: result, analysis_revision: subData.submission_version ?? 0,
        analysis_model_version: ANALYSIS_MODEL_VERSION, analysis_generated_at: new Date().toISOString()
    }).eq('id', submissionId).eq('submission_version', subData.submission_version ?? 0);
    for (const [field, complete] of [['hasDeepAnalysis', hasDeepAnalysis], ['hasDocumentAnalysis', hasDocumentAnalysis]]) {
        if (!complete)
            write = write.or(`analysis_data.is.null,analysis_model_version.is.null,analysis_model_version.neq.${ANALYSIS_MODEL_VERSION},analysis_data->>${field}.is.null,analysis_data->>${field}.eq.false`);
    }
    const { error: saveError } = await write;
    if (saveError)
        console.warn('[AnalysisEngine] Could not cache review', { code: saveError.code });
    return result;
}
// BATCH ANALYSIS ENDPOINT: For Assignment Submissions List
router.post('/batch', async (req, res) => {
    try {
        const { submissionIds } = req.body;
        if (!Array.isArray(submissionIds) || submissionIds.length === 0) {
            return (0, apiResponse_1.sendSuccess)(res, 200, 'Empty batch', { items: {} });
        }
        if (req.user?.role !== 'teacher' || submissionIds.length > 100 ||
            submissionIds.some((id) => typeof id !== 'string')) {
            return (0, apiResponse_1.sendError)(res, 400, 'Batch analysis requires a teacher and at most 100 submission IDs.');
        }
        const items = {};
        // Run batch analyses with concurrency limit
        const limit = 5;
        for (let i = 0; i < submissionIds.length; i += limit) {
            const chunk = submissionIds.slice(i, i + limit);
            await Promise.all(chunk.map(async (id) => {
                try {
                    const access = await (0, accessControl_1.getSubmissionAccess)(id, {
                        id: req.user?.id,
                        role: req.user?.role
                    });
                    if (!access)
                        return;
                    const analysis = await runAnalysisEngine(id, false);
                    items[id] = {
                        submissionId: id,
                        aiLikelihood: analysis.aiLikelihood,
                        aiLikelihoodVerdict: analysis.aiLikelihoodVerdict,
                        assessmentStatus: analysis.assessmentStatus,
                        confidence: analysis.confidence,
                        reviewRecommended: analysis.policyContext?.reviewRecommended ?? false,
                        threshold: analysis.policyContext?.threshold ?? 70,
                        hasDeepAnalysis: analysis.hasDeepAnalysis,
                        totalPasteEvents: analysis.sessionStats.totalPasteEvents,
                        totalTabSwitches: analysis.sessionStats.totalTabSwitches,
                        analyzedAt: new Date().toISOString()
                    };
                }
                catch (e) {
                    items[id] = {
                        submissionId: id,
                        aiLikelihood: null,
                        aiLikelihoodVerdict: 'not_assessed',
                        assessmentStatus: e instanceof Error && e.message.startsWith('INSUFFICIENT_EVIDENCE') ? 'insufficient_data' : 'failed',
                        confidence: 'low',
                        reviewRecommended: false,
                        threshold: 70,
                        hasDeepAnalysis: false,
                        totalPasteEvents: 0,
                        totalTabSwitches: 0
                    };
                }
            }));
        }
        return (0, apiResponse_1.sendSuccess)(res, 200, 'Batch analysis complete', { items });
    }
    catch (e) {
        return (0, apiResponse_1.sendError)(res, 500, 'Batch analysis failed', undefined, e.message);
    }
});
// GET: Single submission analysis (returns quick or existing)
router.get('/:submissionId', async (req, res) => {
    try {
        if (req.user?.role !== 'teacher')
            return (0, apiResponse_1.sendError)(res, 403, 'Teacher access required.');
        const submissionId = req.params.submissionId;
        const access = await (0, accessControl_1.getSubmissionAccess)(submissionId, { id: req.user?.id, role: req.user?.role });
        if (!access)
            return (0, apiResponse_1.sendError)(res, 404, 'Submission not found or access denied.');
        const result = await runAnalysisEngine(submissionId, false);
        return (0, apiResponse_1.sendSuccess)(res, 200, 'Analysis retrieved', result);
    }
    catch (e) {
        return (0, apiResponse_1.sendError)(res, e.message?.startsWith('INSUFFICIENT_EVIDENCE') ? 422 : 500, 'Analysis is unavailable', undefined, e.message);
    }
});
// POST: Run full deep analysis
router.post('/:submissionId', async (req, res) => {
    try {
        const submissionId = req.params.submissionId;
        if (req.user?.role !== 'teacher')
            return (0, apiResponse_1.sendError)(res, 403, 'Teacher access required.');
        const access = await (0, accessControl_1.getSubmissionAccess)(submissionId, { id: req.user?.id, role: req.user?.role });
        if (!access)
            return (0, apiResponse_1.sendError)(res, 404, 'Submission not found or access denied.');
        const deep = req.query.deep === 'true' || req.body?.deep === true;
        const result = await runAnalysisEngine(submissionId, deep);
        return (0, apiResponse_1.sendSuccess)(res, 200, 'Analysis complete', result);
    }
    catch (e) {
        return (0, apiResponse_1.sendError)(res, e.message?.startsWith('INSUFFICIENT_EVIDENCE') ? 422 : 500, 'Analysis is unavailable', undefined, e.message);
    }
});
exports.default = router;
