import type { LLMMessage } from "./ai/types";
import type { DeterministicFlowResult } from "./deterministic-flow";
import type { ChoiceQuestionFlowResult } from "./choice-question-flow";

const MOVE_ON_PATTERN =
  /\b(next\s*question|move\s*on|skip\s*(this|it)?|next\s*one|let'?s\s*(move|continue)\s*(on|forward)?)\b/i;

/** SYSTEM rows the chat client writes when the user navigates manually. */
const NAVIGATION_MARKERS = [
  "[I'd like to go back to the previous question and add more to my answer.]",
  "[I'd like to move on to the next question.]",
];

export function isNavigationMarker(text: string): boolean {
  return NAVIGATION_MARKERS.some((marker) => text.includes(marker));
}

/**
 * A clarification ("what is X?", "I don't understand") is not an answer. If it
 * counted as one, the budget force advances while the candidate is still asking
 * about the current question — which is exactly how a clarification reply ends
 * up attributed to the next question.
 */
const CLARIFICATION_PATTERN =
  /\b(apa itu|apakah itu|maksudnya|maksud pertanyaan|tidak (?:begitu )?paham|nggak paham|gak paham|kurang paham|ulangi|jelaskan pertanyaan|what do you mean|i (?:do not|don't) understand|clarif(?:y|ication)|repeat (?:the )?question|explain the question)\b|不明白|什么意思|听不懂|再说一遍/i;

export function isClarificationRequest(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/[?？]\s*$/.test(t)) return true;
  return CLARIFICATION_PATTERN.test(t);
}

/** Transcript row shape the helpers need (Supabase rows fit structurally). */
export type QuestionTurnRow = {
  role: string;
  content?: string | null;
  timestamp?: string | null;
};

/**
 * Whether the current question has a usable answer. Two clarification rounds
 * count as answered too: otherwise a candidate who keeps asking questions can
 * hold the interview on one question forever (the budget force never fires).
 */
export function hasAnswerOnRecord(rows: QuestionTurnRow[]): boolean {
  const userTexts = rows
    .filter((row) => row.role === "USER")
    .map((row) => row.content ?? "");
  if (userTexts.some((text) => !isClarificationRequest(text))) return true;
  return userTexts.filter((text) => isClarificationRequest(text)).length >= 2;
}

/**
 * Follow-ups actually asked on the question, counted from the first answer.
 * Navigation acknowledgements ("silakan tambahkan jawaban…") and the question
 * ask itself must not consume the budget, or a revisit advances one follow-up
 * early. `rows` must be in chronological order.
 */
export function countFollowUpsAsked(rows: QuestionTurnRow[]): number {
  const firstAnswer = rows.findIndex(
    (row) => row.role === "USER" && !isClarificationRequest(row.content ?? ""),
  );
  if (firstAnswer === -1) return 0;

  let followUps = 0;
  let expectsNavigationAck = false;
  for (let i = firstAnswer + 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.role === "SYSTEM") {
      expectsNavigationAck = isNavigationMarker(row.content ?? "");
      continue;
    }
    if (row.role === "USER") {
      expectsNavigationAck = false;
      continue;
    }
    if (row.role !== "ASSISTANT") continue;
    if (expectsNavigationAck) {
      expectsNavigationAck = false;
      continue;
    }
    followUps += 1;
  }
  return followUps;
}

/** Explicit "moving to the next question" phrasing, so a short paraphrase of the
 *  next question is not mistaken for a follow-up by the marker guard. */
const TRANSITION_PATTERN =
  /\b(next question|move on|next one|lanjut(?: ke)? pertanyaan|pertanyaan berikutnya|selanjutnya|下一个问题|下一题)\b/i;

/** Share of the question's long words that appear in the reply. */
function referencesQuestion(text: string, questionText: string): boolean {
  const words = questionText
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 4);
  if (words.length === 0) return false;
  const lower = text.toLowerCase();
  return words.filter((word) => lower.includes(word)).length / words.length >= 0.4;
}

/**
 * Pure decision matrix for the live interview chat: which markers advance or
 * complete the session, which are suppressed, and what text reaches the
 * transcript. Extracted from /api/ai/chat so the most fragile AI contract —
 * marker-driven progression — is unit-testable without a database or LLM.
 */
export type ChatAdvanceInput = {
  responseContent: string;
  detFlow: DeterministicFlowResult | null;
  choiceFlow: ChoiceQuestionFlowResult | null;
  manualNavigation: boolean;
  currentQuestionIndex: number | undefined;
  questions: { id: string; text: string }[];
  conversationHistory: LLMMessage[];
  /** Hard follow-up budget for the current question (maxFollowUpsForDepth). */
  followUpBudget?: number;
  /** Follow-ups already asked on this question, counted from its first answer. */
  followUpsAskedOnQuestion?: number;
  /** Whether the transcript holds a usable USER answer for the current question. */
  currentQuestionAnswered?: boolean;
};

export type ChatAdvanceResult = {
  questionAdvanced: boolean;
  isComplete: boolean;
  /** Response text with markers stripped — this is what gets persisted. */
  cleanContent: string;
  /** The completion/advance markers as the AI emitted them, pre-guard. */
  markerComplete: boolean;
  /** Advance came from the verbal-transition fallback, not from a marker. */
  advancedWithoutMarker: boolean;
  /** Advance came from the spent follow-up budget, so the reply may still be a
   *  follow-up on the old question — callers replace it with a transition. */
  forcedByBudget: boolean;
  /** Completion came from the spent budget on the last question, not a marker —
   *  callers replace the reply with a deterministic wrap-up. */
  forcedComplete: boolean;
};

export function resolveChatAdvance({
  responseContent,
  detFlow,
  choiceFlow,
  manualNavigation,
  currentQuestionIndex,
  questions,
  conversationHistory,
  followUpBudget,
  followUpsAskedOnQuestion,
  currentQuestionAnswered,
}: ChatAdvanceInput): ChatAdvanceResult {
  const rawIsComplete =
    detFlow?.isComplete ??
    choiceFlow?.isComplete ??
    responseContent.includes("[INTERVIEW_COMPLETE]");
  let questionAdvanced =
    detFlow?.questionAdvanced ??
    choiceFlow?.questionAdvanced ??
    responseContent.includes("[NEXT_QUESTION]");
  const markerAdvanced = questionAdvanced;

  // Ignore [NEXT_QUESTION] in the greeting message — the AI sometimes
  // mistakenly includes it when first asking Q1 from the introduction.
  if (questionAdvanced && conversationHistory.length === 0) {
    questionAdvanced = false;
  }
  if (questionAdvanced && manualNavigation) {
    questionAdvanced = false;
  }

  // The deterministic flow completes exactly on the last question, so its
  // isComplete bypasses the premature-completion guard below.
  let isComplete: boolean;
  if (detFlow) {
    isComplete = rawIsComplete;
  } else {
    // Guard against premature completion: only honor [INTERVIEW_COMPLETE]
    // when the conversation has actually covered the whole script. The AI
    // sometimes emits the marker after a SINGLE_CHOICE selection, reading
    // the option text as a complete answer with reasoning.
    const totalQuestions = questions.length;
    const isOnLastQuestion =
      (currentQuestionIndex ?? 0) >= Math.max(totalQuestions - 1, 0);
    const hasEnoughBackAndForth = conversationHistory.length >= totalQuestions * 2 - 1;
    isComplete = rawIsComplete && isOnLastQuestion && hasEnoughBackAndForth;
  }

  const cleanContent = responseContent
    .replace("[INTERVIEW_COMPLETE]", "")
    .replace("[NEXT_QUESTION]", "")
    .trim();

  // Marker guard: a reply that still asks a question the NEXT script question
  // does not reference is a follow-up with a stray marker, not a transition.
  // Honoring it would bind the follow-up to the next question id.
  if (questionAdvanced && !detFlow && choiceFlow === null) {
    const nextQ = questions[(currentQuestionIndex ?? 0) + 1];
    if (
      nextQ &&
      /[?？]/.test(cleanContent) &&
      !referencesQuestion(cleanContent, nextQ.text) &&
      !TRANSITION_PATTERN.test(cleanContent)
    ) {
      questionAdvanced = false;
    }
  }

  let forcedByBudget = false;
  let forcedComplete = false;

  // Fallback: detect when the AI moved to the next question without the marker.
  // This catches the common case where the user says "next question" and the AI
  // transitions verbally but forgets [NEXT_QUESTION].
  if (
    !manualNavigation &&
    !detFlow &&
    choiceFlow === null &&
    !questionAdvanced &&
    !isComplete &&
    conversationHistory.length > 0
  ) {
    const lastUserMsg = [...conversationHistory]
      .reverse()
      .find((m) => m.role === "user");
    if (lastUserMsg) {
      const userText =
        typeof lastUserMsg.content === "string"
          ? lastUserMsg.content
          : lastUserMsg.content.map((p) => ("text" in p ? p.text : "")).join(" ");
      if (MOVE_ON_PATTERN.test(userText)) {
        const nextQ = questions[(currentQuestionIndex ?? 0) + 1];
        if (nextQ && referencesQuestion(cleanContent, nextQ.text)) {
          questionAdvanced = true;
        }
      }
    }
  }

  // Budget force: the follow-up limit is a HARD limit in the prompt, but the
  // only advancement trigger was the exact [NEXT_QUESTION] string — so a model
  // that transitions verbally without it desyncs UI, per-question timer,
  // sessions.currentQuestionId, and per-answer attribution (answers pile onto
  // one question id, and finish reports "7/12 answered"). When the budget is
  // spent and the current question has an answer on record, advance regardless
  // of markers — the same guarantee the voice relays enforce with
  // finalizeTurnBudgetResponse.
  const budgetSpent =
    typeof followUpBudget === "number" &&
    (followUpsAskedOnQuestion ?? 0) >= followUpBudget &&
    currentQuestionAnswered === true;
  const budgetForceEligible =
    !manualNavigation &&
    !detFlow &&
    choiceFlow === null &&
    !questionAdvanced &&
    !isComplete &&
    budgetSpent;

  if (budgetForceEligible && (currentQuestionIndex ?? 0) < questions.length - 1) {
    questionAdvanced = true;
    forcedByBudget = true;
  }

  // Last question has nowhere to advance to: complete deterministically once
  // its budget is spent, instead of waiting for a marker the model may omit.
  if (budgetForceEligible && questions.length > 0 && (currentQuestionIndex ?? 0) >= questions.length - 1) {
    isComplete = true;
    forcedComplete = true;
  }

  return {
    questionAdvanced,
    isComplete,
    cleanContent,
    markerComplete: rawIsComplete,
    advancedWithoutMarker: questionAdvanced && !markerAdvanced,
    forcedByBudget,
    forcedComplete,
  };
}
