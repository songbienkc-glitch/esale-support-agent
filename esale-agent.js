/**
 * Esale Q&A Support Agent
 * Bước 3 — Input & Output
 * Provider: GreenNode MaaS (VNG Cloud) — OpenAI-compatible
 *
 * Thay đổi so với Bước 2:
 *  - Tool Calling: agent dùng 2 tool có schema rõ ràng thay vì nhồi toàn bộ tài liệu vào prompt
 *      • search_knowledge_base(query)   → tìm đoạn liên quan trong Huong Dan.docx
 *      • save_new_answer(question, answer) → lưu Q&A mới vào cuối tài liệu
 *  - Input schema: { question, channel?, urgency? }
 *  - Output schema: { answer, found_in_kb, escalate, contact_info? }
 */

const AdmZip   = require("adm-zip");
const readline = require("readline");
const https    = require("https");
const path     = require("path");
const fs       = require("fs");

// ─── CẤU HÌNH ────────────────────────────────────────────────────────────────
const CONFIG_FILE    = path.join(__dirname, "config.json");
const KNOWLEDGE_BASE = path.join(__dirname, "Huong Dan.docx");

const MAAS_HOST = "maas-llm-aiplatform-hcm.api.vngcloud.vn";
const MAAS_PATH = "/v1/chat/completions";
const MODEL     = "google/gemma-4-31b-it";

// ─── INPUT SCHEMA ─────────────────────────────────────────────────────────────
// Đầu vào có cấu trúc — channel & urgency là tuỳ chọn
function buildInput(raw) {
  // Hỗ trợ cả chuỗi đơn giản lẫn JSON có cấu trúc
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed.question) return parsed;
    } catch {}
    return { question: raw.trim(), channel: "terminal", urgency: "normal" };
  }
  return raw;
}

// ─── OUTPUT SCHEMA ────────────────────────────────────────────────────────────
function buildOutput({ answer, found_in_kb, escalate, contact_info }) {
  return { answer, found_in_kb: !!found_in_kb, escalate: !!escalate, contact_info: contact_info || null };
}

// ─── CONFIG ───────────────────────────────────────────────────────────────────
function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    try { return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); } catch {}
  }
  return {};
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf8");
}

// ─── DOCX HELPERS ─────────────────────────────────────────────────────────────
function getDocXml(zip) {
  const entry = zip.getEntries().find(e => e.entryName.replace(/\\/g, "/") === "word/document.xml");
  if (!entry) return "";
  return entry.getData().toString("utf8");
}

function readDocx(filePath) {
  const zip     = new AdmZip(filePath);
  const xml     = getDocXml(zip);
  const matches = xml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) || [];
  return matches.map(m => m.replace(/<[^>]+>/g, "")).filter(t => t.trim()).join("\n");
}

function appendToDocx(filePath, question, answer) {
  const zip   = new AdmZip(filePath);
  let   xml   = getDocXml(zip);
  const today = new Date().toLocaleDateString("vi-VN");
  const esc   = s => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");

  const newParas = `
<w:p><w:r><w:t>[Cap nhat: ${today}]</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Cau hoi: </w:t></w:r><w:r><w:t>${esc(question)}</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Tra loi: </w:t></w:r><w:r><w:t>${esc(answer)}</w:t></w:r></w:p>
<w:p><w:r><w:t></w:t></w:r></w:p>`;

  xml = xml.replace("</w:body>", newParas + "</w:body>");
  const entry = zip.getEntries().find(e => e.entryName.replace(/\\/g, "/") === "word/document.xml");
  zip.updateFile(entry.entryName, Buffer.from(xml, "utf8"));
  zip.writeZip(filePath);
}

// ─── TOOL DEFINITIONS (OpenAI function calling schema) ────────────────────────
const TOOLS = [
  {
    type: "function",
    function: {
      name: "search_knowledge_base",
      description: "Tìm kiếm câu trả lời cho câu hỏi trong tài liệu hướng dẫn Esale. Trả về đoạn văn bản liên quan nhất hoặc NOT_FOUND nếu không có.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Câu hỏi hoặc từ khoá cần tìm kiếm trong tài liệu"
          }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "save_new_answer",
      description: "Lưu cặp câu hỏi và câu trả lời mới vào cuối tài liệu Huong Dan.docx. Chỉ gọi sau khi đã có xác nhận từ quản lý.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "Câu hỏi của khách hàng" },
          answer:   { type: "string", description: "Câu trả lời chính xác đã được quản lý xác nhận" }
        },
        required: ["question", "answer"]
      }
    }
  }
];

// ─── UNICODE NORMALIZE (bỏ dấu tiếng Việt để so khớp linh hoạt) ──────────────
function removeDiacritics(str) {
  return str.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D");
}

// ─── TOOL EXECUTOR ────────────────────────────────────────────────────────────
function executeTool(name, args) {
  if (name === "search_knowledge_base") {
    const text     = readDocx(KNOWLEDGE_BASE);
    // Tách query thành các từ, bỏ từ ngắn (<3 ký tự) để giảm nhiễu
    const keywords = removeDiacritics(args.query.toLowerCase())
      .split(/\s+/).filter(w => w.length >= 3);
    const lines    = text.split("\n");

    // Chấm điểm từng dòng: cộng 1 cho mỗi keyword khớp
    const scored = lines.map((line, i) => {
      const norm  = removeDiacritics(line.toLowerCase());
      const score = keywords.reduce((s, kw) => s + (norm.includes(kw) ? 1 : 0), 0);
      return { i, score };
    }).filter(x => x.score > 0);

    if (scored.length === 0) return "NOT_FOUND";

    // Lấy top 5 dòng có điểm cao nhất, lấy đoạn xung quanh
    const top  = scored.sort((a, b) => b.score - a.score).slice(0, 5);
    const seen = new Set();
    const hits = top.map(({ i }) => {
      const start = Math.max(0, i - 3);
      const end   = Math.min(lines.length - 1, i + 10);
      const key   = start + "_" + end;
      if (seen.has(key)) return null;
      seen.add(key);
      return lines.slice(start, end).join("\n");
    }).filter(Boolean);

    return hits.join("\n---\n");
  }

  if (name === "save_new_answer") {
    appendToDocx(KNOWLEDGE_BASE, args.question, args.answer);
    return "OK: da luu vao Huong Dan.docx";
  }

  return "ERROR: unknown tool";
}

// ─── GỌI MAAS API (hỗ trợ tool calling) ─────────────────────────────────────
function callMaaS(apiKey, messages, tools) {
  return new Promise((resolve, reject) => {
    const payload = { model: MODEL, messages, max_tokens: 1024 };
    if (tools) payload.tools = tools;

    const body = JSON.stringify(payload);
    const req  = https.request({
      hostname: MAAS_HOST,
      path:     MAAS_PATH,
      method:   "POST",
      headers: {
        "Authorization":  "Bearer " + apiKey,
        "Content-Type":   "application/json",
        "Content-Length": Buffer.byteLength(body)
      }
    }, res => {
      let d = "";
      res.on("data", c => d += c);
      res.on("end", () => {
        try {
          const j = JSON.parse(d);
          if (res.statusCode !== 200) return reject(new Error(`[${res.statusCode}] ${d}`));
          resolve(j.choices?.[0]?.message || {});
        } catch (e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ─── AGENT LOOP (agentic với tool calling) ───────────────────────────────────
async function runAgent(apiKey, input) {
  const { question, urgency } = input;

  const systemPrompt = `Ban la chuyen vien CSKH cua he thong Esale (Cong ty Thanh Son), 10 nam kinh nghiem.
Nhiem vu: giai dap cau hoi cua dai ly/khach hang mot cach than thien, chuyen nghiep.

QUY TAC:
1. Dung tool search_knowledge_base de tim cau tra loi truoc.
2. Neu tool tra ve NOT_FOUND → KHONG tu tra loi, tra ve NOT_FOUND.
3. Neu tim thay → soan cau tra loi than thien bang tieng Viet, xung "em", goi khach "Anh/Chi".
4. Neu urgency = "urgent" → uu tien huong xu ly ngay, giai thich sau.
5. Ket thuc bang cau moi ho tro them.`;

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user",   content: question }
  ];

  // Thử tool calling trước — nếu model không hỗ trợ thì fallback
  let toolsSupported = true;
  let msg;
  try {
    msg = await callMaaS(apiKey, messages, TOOLS);
  } catch (e) {
    toolsSupported = false;
  }

  // Nếu model trả về tool_calls → thực thi tool
  if (toolsSupported && msg && msg.tool_calls && msg.tool_calls.length > 0) {
    messages.push(msg); // assistant message với tool_calls

    for (const tc of msg.tool_calls) {
      let toolArgs;
      try { toolArgs = JSON.parse(tc.function.arguments); } catch { toolArgs = {}; }
      const toolResult = executeTool(tc.function.name, toolArgs);

      messages.push({
        role:        "tool",
        tool_call_id: tc.id,
        content:     toolResult
      });
    }

    // Gọi lại để lấy câu trả lời cuối
    const finalMsg = await callMaaS(apiKey, messages);
    return finalMsg.content || "";
  }

  // Fallback: model không dùng tool calling → tự search + gọi lại với context
  const searchResult = executeTool("search_knowledge_base", { query: question });

  if (searchResult === "NOT_FOUND") return "NOT_FOUND";

  const fallbackMessages = [
    { role: "system",  content: systemPrompt },
    { role: "user",    content: `Cau hoi: ${question}\n\nThong tin tim duoc tu tai lieu:\n${searchResult}` }
  ];

  const fallbackMsg = await callMaaS(apiKey, fallbackMessages);
  return fallbackMsg.content || "NOT_FOUND";
}

// ─── HỎI QUẢN LÝ ─────────────────────────────────────────────────────────────
function askManager(rl, question) {
  return new Promise(resolve => {
    console.log("\n" + "─".repeat(60));
    console.log("⚠  Cau hoi nay CHUA CO trong tai lieu!");
    console.log("─".repeat(60));
    console.log(`Cau hoi: "${question}"`);
    console.log("─".repeat(60));
    rl.question("Chi nhap cau tra loi chinh xac (Enter de bo qua): ", a => resolve(a.trim()));
  });
}

function promptApiKey(rl) {
  return new Promise(resolve => {
    console.log("\n" + "=".repeat(60));
    console.log("Chua co API Key. Chi nhap GreenNode MaaS API Key:");
    console.log("(Lay tai: https://aiplatform.console.vngcloud.vn/)");
    console.log("=".repeat(60));
    rl.question("API Key (vn-...): ", k => resolve(k.trim()));
  });
}

// ─── VÒNG LẶP CHÍNH ──────────────────────────────────────────────────────────
async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  let cfg = loadConfig();
  if (!cfg.apiKey) {
    cfg.apiKey = await promptApiKey(rl);
    if (!cfg.apiKey) { console.error("Khong co API key, thoat."); rl.close(); return; }
    saveConfig(cfg);
    console.log("Da luu API key.\n");
  }

  const apiKey = cfg.apiKey;

  console.log("\n" + "=".repeat(60));
  console.log("  Esale Q&A Support Agent  —  Buoc 3: Input & Output");
  console.log("  Provider: GreenNode MaaS | Model: " + MODEL);
  console.log("=".repeat(60));
  console.log("  Go 'exit' de thoat | 'reset-key' doi API key");
  console.log("  Tip: Nhap JSON de them metadata: {\"question\":\"...\",\"urgency\":\"urgent\"}");
  console.log("=".repeat(60) + "\n");

  const askQuestion = () => {
    rl.question("Cau hoi: ", async (raw) => {
      const trimmed = raw.trim();
      if (!trimmed)                          { askQuestion(); return; }
      if (trimmed.toLowerCase() === "exit") { rl.close(); return; }
      if (trimmed.toLowerCase() === "reset-key") {
        delete cfg.apiKey; saveConfig(cfg);
        console.log("Da xoa key. Khoi dong lai agent.\n");
        rl.close(); return;
      }

      const input = buildInput(trimmed);
      console.log(`\n[Input] question="${input.question}" urgency=${input.urgency || "normal"}`);
      process.stdout.write("Dang xu ly...");

      try {
        const agentAnswer = await runAgent(apiKey, input);
        process.stdout.write("\r              \r");

        let output;

        if (!agentAnswer || agentAnswer.includes("NOT_FOUND")) {
          // Hỏi quản lý
          rl.pause();
          const managerAnswer = await askManager(rl, input.question);
          rl.resume();

          if (managerAnswer) {
            executeTool("save_new_answer", { question: input.question, answer: managerAnswer });
            console.log("\n[Da luu vao Huong Dan.docx]\n");
            output = buildOutput({ answer: managerAnswer, found_in_kb: false, escalate: false });
          } else {
            console.log("\nBo qua.\n");
            askQuestion(); return;
          }
        } else {
          const needsEscalate = /leo thang|cap tren|gap truc tiep|1900/i.test(agentAnswer);
          output = buildOutput({
            answer:      agentAnswer,
            found_in_kb: true,
            escalate:    needsEscalate,
            contact_info: needsEscalate ? "1900.545.436 nhanh 2 | Zalo: 0903660469" : null
          });
        }

        // In output có cấu trúc
        console.log("\n" + "─".repeat(60));
        console.log("[Output]");
        console.log(`  found_in_kb : ${output.found_in_kb}`);
        console.log(`  escalate    : ${output.escalate}`);
        if (output.contact_info) console.log(`  contact_info: ${output.contact_info}`);
        console.log("─".repeat(60));
        console.log(output.answer);
        console.log("─".repeat(60) + "\n");

      } catch (err) {
        process.stdout.write("\r");
        console.error("Loi:", err.message);
        if (err.message.includes("401") || err.message.includes("403"))
          console.log("API Key co the het han. Go 'reset-key'.");
      }

      askQuestion();
    });
  };

  askQuestion();
}

main();
