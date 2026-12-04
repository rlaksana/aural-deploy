import assert from "node:assert/strict";
import test from "node:test";
import {
  countFollowUpsAsked,
  hasAnswerOnRecord,
  isClarificationRequest,
  isNavigationMarker,
  resolveChatAdvance,
} from "../src/lib/chat-advance";
import type { LLMMessage } from "../src/lib/ai/types";

const QUESTIONS = [
  { id: "q1", text: "Tell me about your REST API experience" },
  { id: "q2", text: "Explain your database indexing strategy" },
];

function history(...entries: { role: "user" | "assistant"; content: string }[]): LLMMessage[] {
  return entries.map((e) => ({ role: e.role, content: e.content }));
}

const midConversation = history(
  { role: "assistant", content: "Welcome!" },
  { role: "user", content: "I have built REST APIs for years." },
);

const llm = (content: string) => ({
  responseContent: content,
  detFlow: null,
  choiceFlow: null,
  manualNavigation: false,
  currentQuestionIndex: 0,
  questions: QUESTIONS,
  conversationHistory: midConversation,
});

test("plain LLM text mid-question does not advance or complete", () => {
  const r = resolveChatAdvance(llm("Great, can you tell me more about that?"));
  assert.equal(r.questionAdvanced, false);
  assert.equal(r.isComplete, false);
  assert.equal(r.cleanContent, "Great, can you tell me more about that?");
  assert.equal(r.markerComplete, false);
  assert.equal(r.advancedWithoutMarker, false);
});

test("[NEXT_QUESTION] mid-conversation advances and the marker is stripped", () => {
  const r = resolveChatAdvance(
    llm("Thanks. Let's move on. [NEXT_QUESTION] So, explain your database indexing strategy."),
  );
  assert.equal(r.questionAdvanced, true);
  assert.equal(r.isComplete, false);
  assert.doesNotMatch(r.cleanContent, /\[NEXT_QUESTION\]/);
  assert.match(r.cleanContent, /database indexing/);
  assert.equal(r.advancedWithoutMarker, false);
});

test("[NEXT_QUESTION] in the greeting (empty history) is suppressed", () => {
  const r = resolveChatAdvance({
    ...llm("Hello! [NEXT_QUESTION] First question: tell me about REST."),
    conversationHistory: [],
  });
  assert.equal(r.questionAdvanced, false);
  // The marker is still stripped so the transcript stays clean.
  assert.doesNotMatch(r.cleanContent, /\[NEXT_QUESTION\]/);
});

test("manualNavigation suppresses advancement even with the marker", () => {
  const r = resolveChatAdvance({
    ...llm("Moving on. [NEXT_QUESTION] Next up: indexing."),
    manualNavigation: true,
  });
  assert.equal(r.questionAdvanced, false);
});

test("[INTERVIEW_COMPLETE] off the last question is suppressed", () => {
  // Long conversation, but only on question 1 of 2.
  const long = history(
    ...Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `exchange ${i}`,
    })),
  );
  const r = resolveChatAdvance({
    ...llm("Wonderful. [INTERVIEW_COMPLETE]"),
    currentQuestionIndex: 0,
    conversationHistory: long,
  });
  assert.equal(r.markerComplete, true);
  assert.equal(r.isComplete, false);
  assert.doesNotMatch(r.cleanContent, /\[INTERVIEW_COMPLETE\]/);
});

test("[INTERVIEW_COMPLETE] on the last question without enough back-and-forth is suppressed", () => {
  // Last question (index 1) needs history >= 2*2-1 = 3; only 2 present.
  const short = history(
    { role: "assistant", content: "Next question" },
    { role: "user", content: "B-tree everywhere." },
  );
  const r = resolveChatAdvance({
    ...llm("Thanks so much. [INTERVIEW_COMPLETE]"),
    currentQuestionIndex: 1,
    conversationHistory: short,
  });
  assert.equal(r.isComplete, false);
});

test("[INTERVIEW_COMPLETE] on the last question with enough back-and-forth completes", () => {
  const enough = history(
    { role: "assistant", content: "Next question" },
    { role: "user", content: "B-tree everywhere." },
    { role: "assistant", content: "Why?" },
    { role: "user", content: "Because lookups." },
    { role: "assistant", content: "Interesting." },
  );
  const r = resolveChatAdvance({
    ...llm("Perfect. [INTERVIEW_COMPLETE]"),
    currentQuestionIndex: 1,
    conversationHistory: enough,
  });
  assert.equal(r.isComplete, true);
  assert.equal(r.questionAdvanced, false);
});

test("deterministic flow completion bypasses the premature-completion guard", () => {
  const r = resolveChatAdvance({
    responseContent: "Terima kasih! Itu adalah pertanyaan terakhir.",
    detFlow: { content: "x", questionAdvanced: false, isComplete: true },
    choiceFlow: null,
    manualNavigation: false,
    currentQuestionIndex: 0,
    questions: QUESTIONS,
    // Would fail the back-and-forth guard, but detFlow is exempt.
    conversationHistory: history({ role: "user", content: "Selected option A" }),
  });
  assert.equal(r.isComplete, true);
});

test("choice flow advance is honored; its completion still faces the guard", () => {
  const advanced = resolveChatAdvance({
    responseContent: "Terima kasih sudah berbagi. Kita lanjut ke pertanyaan berikutnya.",
    detFlow: null,
    choiceFlow: { content: "x", questionAdvanced: true, isComplete: false },
    manualNavigation: false,
    currentQuestionIndex: 0,
    questions: QUESTIONS,
    conversationHistory: midConversation,
  });
  assert.equal(advanced.questionAdvanced, true);

  const complete = resolveChatAdvance({
    responseContent: "Wawancara sudah selesai.",
    detFlow: null,
    choiceFlow: { content: "x", questionAdvanced: false, isComplete: true },
    manualNavigation: false,
    currentQuestionIndex: 1,
    questions: QUESTIONS,
    // Guard still applies: too little back-and-forth.
    conversationHistory: history({ role: "user", content: "Karena A." }),
  });
  assert.equal(complete.isComplete, false);
});

test("move-on fallback: verbal transition naming the next question advances without a marker", () => {
  const r = resolveChatAdvance({
    ...llm("So, tell me about your database indexing strategy and how you choose indexes."),
    conversationHistory: history(
      { role: "assistant", content: "Welcome!" },
      { role: "user", content: "next question please" },
    ),
  });
  assert.equal(r.questionAdvanced, true);
  assert.equal(r.advancedWithoutMarker, true);
});

test("move-on fallback does not fire when the response ignores the next question", () => {
  const r = resolveChatAdvance({
    ...llm("Great answer."),
    conversationHistory: history(
      { role: "assistant", content: "Welcome!" },
      { role: "user", content: "skip this" },
    ),
  });
  assert.equal(r.questionAdvanced, false);
  assert.equal(r.advancedWithoutMarker, false);
});

test("manualNavigation also blocks the move-on fallback", () => {
  const r = resolveChatAdvance({
    ...llm("So, tell me about your database indexing strategy and how you choose indexes."),
    manualNavigation: true,
    conversationHistory: history(
      { role: "assistant", content: "Welcome!" },
      { role: "user", content: "next question please" },
    ),
  });
  assert.equal(r.questionAdvanced, false);
});

test("empty provider response is a safe no-op", () => {
  const r = resolveChatAdvance(llm(""));
  assert.equal(r.questionAdvanced, false);
  assert.equal(r.isComplete, false);
  assert.equal(r.cleanContent, "");
});

// ── Follow-up budget force ───────────────────────────────────────
// The budget lives in the prompt only; a model that transitions without the
// exact [NEXT_QUESTION] marker desyncs UI/timer/attribution. When the budget
// is spent and the question has an answer on record, advance regardless.

test("budget force: exhausted budget + answered question advances without a marker", () => {
  // MODERATE (budget 2): ask + 2 follow-ups = 3 assistant turns on q1.
  const r = resolveChatAdvance({
    ...llm("Great point. So, explain your database indexing strategy."),
    followUpBudget: 2,
    followUpsAskedOnQuestion: 2,
    currentQuestionAnswered: true,
  });
  assert.equal(r.questionAdvanced, true);
  assert.equal(r.isComplete, false);
  assert.equal(r.advancedWithoutMarker, true);
});

test("budget force does not fire while the budget still has room", () => {
  // Ask + 1 follow-up = 2 assistant turns; budget 2 not yet exhausted.
  const r = resolveChatAdvance({
    ...llm("Can you tell me more about that?"),
    followUpBudget: 2,
    followUpsAskedOnQuestion: 1,
    currentQuestionAnswered: true,
  });
  assert.equal(r.questionAdvanced, false);
});

test("budget force does not fire when the question has no answer on record", () => {
  const r = resolveChatAdvance({
    ...llm("Are you still there?"),
    followUpBudget: 2,
    followUpsAskedOnQuestion: 2,
    currentQuestionAnswered: false,
  });
  assert.equal(r.questionAdvanced, false);
});

test("budget force completes the last question instead of advancing", () => {
  // No next question to advance to; a spent budget ends the interview even
  // when the model omits [INTERVIEW_COMPLETE].
  const r = resolveChatAdvance({
    ...llm("Thanks, anything else to add?"),
    currentQuestionIndex: 1,
    followUpBudget: 2,
    followUpsAskedOnQuestion: 2,
    currentQuestionAnswered: true,
  });
  assert.equal(r.questionAdvanced, false);
  assert.equal(r.isComplete, true);
  assert.equal(r.forcedComplete, true);
});

test("last question does not complete while the budget still has room", () => {
  const r = resolveChatAdvance({
    ...llm("Can you tell me more about that?"),
    currentQuestionIndex: 1,
    followUpBudget: 2,
    followUpsAskedOnQuestion: 1,
    currentQuestionAnswered: true,
  });
  assert.equal(r.isComplete, false);
  assert.equal(r.forcedComplete, false);
});

test("budget force does not override manual navigation or the deterministic/choice flows", () => {
  const manual = resolveChatAdvance({
    ...llm("Moving along."),
    manualNavigation: true,
    followUpBudget: 2,
    followUpsAskedOnQuestion: 2,
    currentQuestionAnswered: true,
  });
  assert.equal(manual.questionAdvanced, false);

  const det = resolveChatAdvance({
    responseContent: "Terima kasih.",
    detFlow: { content: "x", questionAdvanced: false, isComplete: false },
    choiceFlow: null,
    manualNavigation: false,
    currentQuestionIndex: 0,
    questions: QUESTIONS,
    conversationHistory: midConversation,
    followUpBudget: 2,
    followUpsAskedOnQuestion: 2,
    currentQuestionAnswered: true,
  });
  assert.equal(det.questionAdvanced, false);

  const choice = resolveChatAdvance({
    responseContent: "Baik. Kenapa kamu memilih opsi itu?",
    detFlow: null,
    choiceFlow: { content: "x", questionAdvanced: false, isComplete: false },
    manualNavigation: false,
    currentQuestionIndex: 0,
    questions: QUESTIONS,
    conversationHistory: midConversation,
    followUpBudget: 2,
    followUpsAskedOnQuestion: 2,
    currentQuestionAnswered: true,
  });
  assert.equal(choice.questionAdvanced, false);
});

test("budget force honors LIGHT depth: first answer moves on immediately", () => {
  // LIGHT (budget 0): ask = 1 assistant turn; answered → advance.
  const r = resolveChatAdvance({
    ...llm("Thanks. Next up: your database indexing strategy."),
    followUpBudget: 0,
    followUpsAskedOnQuestion: 0,
    currentQuestionAnswered: true,
  });
  assert.equal(r.questionAdvanced, true);
});

test("budget force does not fire when the marker already advanced", () => {
  // Marker path wins; advancedWithoutMarker must stay false for logging.
  const r = resolveChatAdvance({
    ...llm("Moving on. [NEXT_QUESTION] Next: indexing."),
    followUpBudget: 2,
    followUpsAskedOnQuestion: 2,
    currentQuestionAnswered: true,
  });
  assert.equal(r.questionAdvanced, true);
  assert.equal(r.advancedWithoutMarker, false);
  assert.equal(r.forcedByBudget, false);
});

test("budget force flags forcedByBudget so the route can replace a stale follow-up", () => {
  const r = resolveChatAdvance({
    ...llm("Great point. Can you tell me more about that?"),
    followUpBudget: 0,
    followUpsAskedOnQuestion: 0,
    currentQuestionAnswered: true,
  });
  assert.equal(r.questionAdvanced, true);
  assert.equal(r.forcedByBudget, true);
});

// ── Clarification vs answer ──────────────────────────────────────
// A clarification must not satisfy the follow-up budget; otherwise the budget
// force advances mid-question and the clarification reply lands on the next id.

test("isClarificationRequest detects clarifications and question-only replies", () => {
  assert.equal(
    isClarificationRequest("saya tidak paham dengan pertanyaannya? Apa itu artikel SCI?"),
    true,
  );
  assert.equal(isClarificationRequest("What do you mean by SCI?"), true);
  assert.equal(isClarificationRequest("不明白这个问题"), true);
  assert.equal(isClarificationRequest(""), false);
});

test("isClarificationRequest leaves substantive answers alone", () => {
  assert.equal(
    isClarificationRequest(
      "Kami memakai TF-IDF dan cosine similarity karena paling sederhana dan sesuai deadline.",
    ),
    false,
  );
});

// ── Marker guard ─────────────────────────────────────────────────
// A stray [NEXT_QUESTION] on a follow-up must not advance: the reply asks about
// the CURRENT question, so binding it to the next id misattributes the answer.

test("marker on a follow-up question does not advance", () => {
  const r = resolveChatAdvance({
    ...llm("Boleh jelaskan lebih detail tentang proyek itu? [NEXT_QUESTION]"),
    followUpBudget: 2,
    followUpsAskedOnQuestion: 0,
    currentQuestionAnswered: true,
  });
  assert.equal(r.questionAdvanced, false);
  assert.doesNotMatch(r.cleanContent, /\[NEXT_QUESTION\]/);
});

test("marker on a transition that references the next question advances", () => {
  const r = resolveChatAdvance(
    llm("Thanks. Next: how do you choose a database indexing strategy? [NEXT_QUESTION]"),
  );
  assert.equal(r.questionAdvanced, true);
});

test("marker on an explicit move-on paraphrase still advances", () => {
  const r = resolveChatAdvance(
    llm("Baik. Lanjut ke pertanyaan berikutnya: bagaimana pengalaman Anda dengan API? [NEXT_QUESTION]"),
  );
  assert.equal(r.questionAdvanced, true);
});

// ── Budget accounting ───────────────────────────────────────────

test("countFollowUpsAsked ignores the ask and navigation acknowledgements", () => {
  const rows = [
    { role: "ASSISTANT", content: "Tell me about your REST API experience" },
    { role: "USER", content: "I built REST APIs for years." },
    { role: "ASSISTANT", content: "Which framework did you use?" },
    { role: "SYSTEM", content: "[I'd like to move on to the next question.]" },
    { role: "ASSISTANT", content: "Baik, lanjut ke pertanyaan berikutnya." },
    { role: "USER", content: "Saya memakai Django." },
    { role: "ASSISTANT", content: "Bagaimana Anda menguji endpoint itu?" },
  ];
  assert.equal(countFollowUpsAsked(rows), 2);
});

test("countFollowUpsAsked counts nothing before the first real answer", () => {
  const rows = [
    { role: "ASSISTANT", content: "Tell me about your REST API experience" },
    { role: "USER", content: "Apa itu REST?" },
    { role: "ASSISTANT", content: "REST adalah gaya arsitektur HTTP." },
  ];
  assert.equal(countFollowUpsAsked(rows), 0);
});

test("hasAnswerOnRecord treats two clarification rounds as answered to avoid a stall", () => {
  const clarification = "Apa itu SCI?";
  assert.equal(
    hasAnswerOnRecord([
      { role: "ASSISTANT", content: "Ask 1" },
      { role: "USER", content: clarification },
    ]),
    false,
  );
  assert.equal(
    hasAnswerOnRecord([
      { role: "USER", content: clarification },
      { role: "USER", content: "Maksudnya bagaimana?" },
    ]),
    true,
  );
  assert.equal(
    hasAnswerOnRecord([{ role: "USER", content: "Saya memakai TF-IDF." }]),
    true,
  );
});

test("isNavigationMarker recognizes the client's SYSTEM rows", () => {
  assert.equal(
    isNavigationMarker("[I'd like to go back to the previous question and add more to my answer.]"),
    true,
  );
  assert.equal(isNavigationMarker("just a note"), false);
});
