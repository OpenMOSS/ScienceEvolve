/** Topology of saved projects created with the former six-agent default. */
export const LEGACY_RESEARCH_WORKFLOW = {
  schemaVersion: 3,
  agents: [
    { name: "main", template: "main" },
    { name: "文献研究员", template: "idea" },
    { name: "因果裁判", template: "review" },
    { name: "证据复核员", template: "review" },
    { name: "定点补证员", template: "idea" },
    { name: "研究总编", template: "writing" }
  ],
  collaborations: [],
  scopedWorkflow: { schemaVersion: 1,
    rootAgentIds: ["main", "文献研究员", "因果裁判", "证据复核员", "定点补证员", "研究总编"], groups: [] },
  input: { source: "input", target: "main" },
  routes: {
    main: ["文献研究员", "因果裁判", "证据复核员", "定点补证员", "研究总编"].map(target => ({ target, kind: "weak" })),
    文献研究员: [{ target: "因果裁判", kind: "strong" }],
    因果裁判: [{ target: "证据复核员", kind: "weak" }, { target: "研究总编", kind: "weak" }],
    证据复核员: [{ target: "定点补证员", kind: "strong" }],
    定点补证员: [{ target: "证据复核员", kind: "strong" }],
    研究总编: [{ target: "main", kind: "strong" }]
  },
  loops: [{ id: "evidence_refinement", from: "定点补证员", to: "证据复核员", maxIterations: 2, exitTo: "研究总编" }],
  termination: { agent: "main", condition: "核验报告及图表后结束。", decisionBy: "main", automatic: false },
  resultFormat: { presets: ["报告", "图表"], custom: "" }
} as const;
