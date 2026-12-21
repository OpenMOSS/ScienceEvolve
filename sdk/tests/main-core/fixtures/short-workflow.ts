/** Three-agent workflow topology used by the milestone regression tests. */
export const SHORT_WORKFLOW = {
  schemaVersion: 3,
  agents: [
    { name: "main", template: "main", description: "明确研究目标、分配任务并验收成果" },
    { name: "研究员", template: "idea", description: "收集资料，分析问题并核实关键发现" },
    { name: "撰稿人", template: "writing", description: "根据研究结果整理交付文件" }
  ],
  collaborations: [],
  scopedWorkflow: { schemaVersion: 1, rootAgentIds: ["main", "研究员", "撰稿人"], groups: [] },
  input: { source: "input", target: "main" },
  routes: {
    main: [{ target: "研究员", kind: "weak" }, { target: "撰稿人", kind: "weak" }],
    研究员: [{ target: "撰稿人", kind: "strong" }],
    撰稿人: [{ target: "main", kind: "strong" }]
  },
  canvas: {
    schemaVersion: 1,
    layoutMode: "layered",
    nodes: {
      input: { x: 20, y: 160 }, main: { x: 330, y: 160 },
      研究员: { x: 640, y: 40 }, 撰稿人: { x: 640, y: 280 },
      finish: { x: 330, y: 400 }
    },
    edges: {
      "input->main:0": { sourcePort: "right", targetPort: "left" },
      "main->研究员:0": { sourcePort: "right", targetPort: "left" },
      "main->撰稿人:1": { sourcePort: "top", targetPort: "top" },
      "研究员->撰稿人:0": { sourcePort: "bottom", targetPort: "top" },
      "撰稿人->main:0": { sourcePort: "left", targetPort: "right" },
      "main->finish:0": { sourcePort: "bottom", targetPort: "top" }
    },
    viewport: { x: 0, y: 0, zoom: 1 },
    connections: { input: true, termination: true }
  },
  decisionPlans: {
    main: "根据用户要求明确研究目标和交付标准，先安排研究员开展研究。收到成稿后，读取交付文件并核对关键依据和用户要求。仅需修改成稿时可直接交给撰稿人。",
    研究员: "围绕研究问题分析用户提供的材料，按需检索或验证，记录关键发现、依据和局限，交给撰稿人。",
    撰稿人: "依据研究员的发现，按用户要求整理成果，注明关键结论的依据和不确定性，将实际文件交给 Main 验收。"
  },
  allowUserIntervention: true,
  allowMainReconfiguration: true,
  termination: { agent: "main", condition: "交付文件可读，回应了用户的研究问题，关键结论有依据，已说明尚未解决的问题。", decisionBy: "main", automatic: false },
  resultFormat: { presets: ["报告"], custom: "按用户指定的格式交付，未指定时提供简明研究报告。" }
} as const;
