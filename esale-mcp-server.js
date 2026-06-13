/**
 * Esale MCP Server
 * Bước 4 — MCP & Tools
 *
 * Đóng gói các tool của Esale Q&A Agent thành MCP server chuẩn.
 * Giao tiếp qua stdio — tương thích với Claude Code, Claude Desktop và
 * bất kỳ MCP client nào.
 *
 * Tools được expose:
 *   • search_knowledge_base  — tìm thông tin trong Huong Dan.docx
 *   • save_new_answer        — lưu Q&A mới vào cuối tài liệu
 *   • answer_customer        — trả lời khách hàng qua GreenNode MaaS
 */

const { McpServer }               = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport }    = require("@modelcontextprotocol/sdk/server/stdio.js");
const { z }                       = require("zod");
const AdmZip                      = require("adm-zip");
const https                       = require("https");
const path                        = require("path");
const fs                          = require("fs");

// ─── PATHS & CONFIG ───────────────────────────────────────────────────────────
const KNOWLEDGE_BASE = path.join(__dirname, "Huong Dan.docx");
const CONFIG_FILE    = path.join(__dirname, "config.json");

const MAAS_HOST = "maas-llm-aiplatform-hcm.api.vngcloud.vn";
const MAAS_PATH = "/v1/chat/completions";
const MODEL     = "google/gemma-4-31b-it";

function getApiKey() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")).apiKey || ""; } catch { return ""; }
}

// ─── DOCX HELPERS ─────────────────────────────────────────────────────────────
function getDocXml(zip) {
  const entry = zip.getEntries().find(e => e.entryName.replace(/\\/g, "/") === "word/document.xml");
  if (!entry) return "";
  return entry.getData().toString("utf8");
}

function readDocx(fp) {
  const zip = new AdmZip(fp);
  const xml = getDocXml(zip);
  const m   = xml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) || [];
  return m.map(x => x.replace(/<[^>]+>/g, "")).filter(t => t.trim()).join("\n");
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

// ─── SEARCH (tách từ khoá, chấm điểm, normalize dấu tiếng Việt) ──────────────
function removeDiacritics(str) {
  return str.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D");
}

function searchKnowledgeBase(query) {
  if (!fs.existsSync(KNOWLEDGE_BASE)) return { found: false, content: "Khong tim thay file Huong Dan.docx" };

  const text     = readDocx(KNOWLEDGE_BASE);
  const keywords = removeDiacritics(query.toLowerCase()).split(/\s+/).filter(w => w.length >= 3);
  const lines    = text.split("\n");

  const scored = lines.map((line, i) => {
    const norm  = removeDiacritics(line.toLowerCase());
    const score = keywords.reduce((s, kw) => s + (norm.includes(kw) ? 1 : 0), 0);
    return { i, score };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 5);

  if (scored.length === 0) return { found: false, content: "NOT_FOUND" };

  const seen = new Set();
  const hits = scored.map(({ i }) => {
    const start = Math.max(0, i - 3);
    const end   = Math.min(lines.length - 1, i + 10);
    const key   = start + "_" + end;
    if (seen.has(key)) return null;
    seen.add(key);
    return lines.slice(start, end).join("\n");
  }).filter(Boolean);

  return { found: true, content: hits.join("\n---\n") };
}

// ─── MAAS API ─────────────────────────────────────────────────────────────────
function callMaaS(messages) {
  const apiKey = getApiKey();
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: MODEL, messages, max_tokens: 1024 });
    const req  = https.request({
      hostname: MAAS_HOST, path: MAAS_PATH, method: "POST",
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
          if (res.statusCode !== 200) return reject(new Error("[" + res.statusCode + "] " + d));
          resolve(j.choices?.[0]?.message?.content || "");
        } catch(e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ─── MCP SERVER ───────────────────────────────────────────────────────────────
const server = new McpServer({
  name:    "esale-support",
  version: "1.0.0"
});

// Tool 1: search_knowledge_base
server.tool(
  "search_knowledge_base",
  "Tìm kiếm câu trả lời trong tài liệu hướng dẫn Esale (Huong Dan.docx). Trả về đoạn liên quan nhất hoặc NOT_FOUND.",
  {
    query: z.string().describe("Câu hỏi hoặc từ khoá cần tìm trong tài liệu")
  },
  async ({ query }) => {
    const result = searchKnowledgeBase(query);
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          found:   result.found,
          content: result.content
        }, null, 2)
      }]
    };
  }
);

// Tool 2: save_new_answer
server.tool(
  "save_new_answer",
  "Lưu cặp câu hỏi và câu trả lời mới vào cuối tài liệu Huong Dan.docx. Chỉ gọi sau khi đã được quản lý xác nhận.",
  {
    question: z.string().describe("Câu hỏi của khách hàng"),
    answer:   z.string().describe("Câu trả lời chính xác đã được xác nhận")
  },
  async ({ question, answer }) => {
    try {
      appendToDocx(KNOWLEDGE_BASE, question, answer);
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ success: true, message: "Da luu vao Huong Dan.docx" })
        }]
      };
    } catch (err) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ success: false, error: err.message })
        }]
      };
    }
  }
);

// Tool 3: answer_customer
server.tool(
  "answer_customer",
  "Trả lời câu hỏi của khách hàng Esale. Tự động tìm trong tài liệu và soạn câu trả lời bằng tiếng Việt qua GreenNode MaaS.",
  {
    question: z.string().describe("Câu hỏi của khách hàng"),
    urgency:  z.enum(["normal", "urgent"]).optional().describe("Mức độ khẩn cấp: normal (mặc định) hoặc urgent")
  },
  async ({ question, urgency = "normal" }) => {
    const searchResult = searchKnowledgeBase(question);

    if (!searchResult.found) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            answer:      null,
            found_in_kb: false,
            escalate:    false,
            note:        "Cau hoi nay chua co trong tai lieu. Can xac nhan tu quan ly truoc khi tra loi."
          }, null, 2)
        }]
      };
    }

    const urgencyNote = urgency === "urgent"
      ? "Khach dang rat gap, hay uu tien huong xu ly ngay, giai thich sau."
      : "";

    const messages = [
      {
        role:    "system",
        content: `Ban la chuyen vien CSKH cua he thong Esale 10 nam kinh nghiem. ${urgencyNote}
Dua vao thong tin tu tai lieu duoi day, hay soan cau tra loi than thien, chuyen nghiep bang tieng Viet.
Xung "em", goi khach "Anh/Chi" hoac "Quy dai ly". Ket thuc bang cau moi ho tro them.`
      },
      {
        role:    "user",
        content: `Cau hoi: ${question}\n\nThong tin tu tai lieu:\n${searchResult.content}`
      }
    ];

    try {
      const answer        = await callMaaS(messages);
      const needsEscalate = /leo thang|cap tren|gap truc tiep|1900/i.test(answer);

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            answer,
            found_in_kb:  true,
            escalate:     needsEscalate,
            contact_info: needsEscalate ? "1900.545.436 nhanh 2 | Zalo: 0903660469" : null
          }, null, 2)
        }]
      };
    } catch (err) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ error: err.message })
        }],
        isError: true
      };
    }
  }
);

// ─── KHỞI ĐỘNG ────────────────────────────────────────────────────────────────
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // MCP server giao tiếp qua stdio — không in ra stdout
  process.stderr.write("Esale MCP Server dang chay (stdio)...\n");
}

main().catch(err => {
  process.stderr.write("Loi: " + err.message + "\n");
  process.exit(1);
});
