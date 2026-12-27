export function makeStructuredMockBody(model: string, sys: string, inputJson: string) {
  const input = JSON.parse(inputJson);
  let payload: unknown;
  if (sys.includes("Stage 1 (Bull)")) {
    payload = {
      stance: "supported",
      selectedIds: input.bullCandidates.slice(0, 2).map((c: { id: string }) => c.id),
    };
  } else if (sys.includes("Stage 2 (Bear)")) {
    const picks = input.bearCandidates.slice(0, 1);
    const challenges = [...new Set(picks.flatMap((p: { challengesBullIds: string[] }) => p.challengesBullIds))].slice(0, 4);
    payload = picks.length
      ? { stance: "supported", selectedIds: picks.map((p: { id: string }) => p.id), challengesBullIds: challenges }
      : { stance: "insufficient_evidence", selectedIds: [], challengesBullIds: [] };
  } else {
    const topic = input.questionOptions[0];
    const hasBull = input.bullCase.selected.length > 0;
    const hasBear = input.bearCase.selected.length > 0;
    payload = {
      balance: hasBull && hasBear ? "equivalent" : hasBull ? "bull_stronger" : "insufficient_evidence",
      evidenceQuality: "MEDIUM",
      weighedBullIds: input.bullCase.selected.slice(0, 2).map((x: { id: string }) => x.id),
      weighedBearIds: input.bearCase.selected.slice(0, 2).map((x: { id: string }) => x.id),
      unresolvedQuestionTopic: topic.topic,
      questionEvidenceIds: topic.evidenceOptions.slice(0, 2).map((e: { id: string }) => e.id),
    };
  }
  return {
    model,
    usage: { prompt_tokens: 700, completion_tokens: 90, total_tokens: 790 },
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify(payload) } }],
  };
}
