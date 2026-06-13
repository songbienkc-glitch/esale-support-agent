/**
 * Esale Agent — HTTP Server (AgentBase Runtime)
 * Port 8080, GET /health, POST /invocations
 */

const http    = require("http");
const path    = require("path");
const fs      = require("fs");
const AdmZip  = require("adm-zip");
const https   = require("https");

const PORT           = 8080;
// Hỗ trợ cả tên file gốc (local) và tên không dấu cách (Docker image)
const KNOWLEDGE_BASE = fs.existsSync(path.join(__dirname, "HuongDan.docx"))
  ? path.join(__dirname, "HuongDan.docx")
  : path.join(__dirname, "Huong Dan.docx");
const CONFIG_FILE    = path.join(__dirname, "config.json");

// ─── LLM config từ env (AgentBase inject) hoặc config.json ───────────────────
function getLLMConfig() {
  const apiKey   = process.env.LLM_API_KEY
    || (fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE,"utf8")).apiKey : "");
  const baseUrl  = process.env.LLM_BASE_URL  || "https://maas-llm-aiplatform-hcm.api.vngcloud.vn/v1";
  const model    = process.env.LLM_MODEL     || "google/gemma-4-31b-it";
  return { apiKey, baseUrl, model };
}

// ─── DOCX helpers ─────────────────────────────────────────────────────────────
function getDocXml(zip) {
  const entry = zip.getEntries().find(e => e.entryName.replace(/\\/g, "/") === "word/document.xml");
  return entry ? entry.getData().toString("utf8") : "";
}
function readDocx(fp) {
  const zip = new AdmZip(fp);
  const xml = getDocXml(zip);
  return (xml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) || [])
    .map(x => x.replace(/<[^>]+>/g, "")).filter(t => t.trim()).join("\n");
}
function appendToDocx(filePath, question, answer) {
  const zip   = new AdmZip(filePath);
  let   xml   = getDocXml(zip);
  const today = new Date().toLocaleDateString("vi-VN");
  const esc   = s => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const paras = `\n<w:p><w:r><w:t>[Cap nhat: ${today}]</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Cau hoi: </w:t></w:r><w:r><w:t>${esc(question)}</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Tra loi: </w:t></w:r><w:r><w:t>${esc(answer)}</w:t></w:r></w:p>
<w:p><w:r><w:t></w:t></w:r></w:p>`;
  xml = xml.replace("</w:body>", paras + "</w:body>");
  const entry = zip.getEntries().find(e => e.entryName.replace(/\\/g,"/") === "word/document.xml");
  zip.updateFile(entry.entryName, Buffer.from(xml,"utf8"));
  zip.writeZip(filePath);
}

// ─── Normalize dấu + search ───────────────────────────────────────────────────
function removeDiacritics(str) {
  return str.normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/đ/g,"d").replace(/Đ/g,"D");
}
function searchKB(query) {
  if (!fs.existsSync(KNOWLEDGE_BASE)) return { found: false, content: "NOT_FOUND" };
  const text     = readDocx(KNOWLEDGE_BASE);
  const keywords = removeDiacritics(query.toLowerCase()).split(/\s+/).filter(w => w.length >= 3);
  const lines    = text.split("\n");
  const scored   = lines.map((line,i) => {
    const norm  = removeDiacritics(line.toLowerCase());
    const score = keywords.reduce((s,kw) => s + (norm.includes(kw)?1:0), 0);
    return { i, score };
  }).filter(x => x.score > 0).sort((a,b) => b.score - a.score).slice(0,5);
  if (!scored.length) return { found: false, content: "NOT_FOUND" };
  const seen = new Set();
  const hits = scored.map(({i}) => {
    const k = Math.max(0,i-3)+"_"+Math.min(lines.length-1,i+10);
    if (seen.has(k)) return null; seen.add(k);
    return lines.slice(Math.max(0,i-3), Math.min(lines.length-1,i+10)).join("\n");
  }).filter(Boolean);
  return { found: true, content: hits.join("\n---\n") };
}

// ─── MaaS call ────────────────────────────────────────────────────────────────
function callLLM(messages) {
  const { apiKey, baseUrl, model } = getLLMConfig();
  const urlObj = new URL(baseUrl + "/chat/completions");
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model, messages, max_tokens: 1024 });
    const req  = https.request({
      hostname: urlObj.hostname,
      path:     urlObj.pathname,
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
          if (res.statusCode !== 200) return reject(new Error("[" + res.statusCode + "] " + d));
          resolve(j.choices?.[0]?.message?.content || "");
        } catch(e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.write(body); req.end();
  });
}

// ─── Agent logic ──────────────────────────────────────────────────────────────
async function answerQuestion(question, urgency = "normal") {
  const sr = searchKB(question);
  if (!sr.found) {
    return { answer: null, found_in_kb: false, escalate: false,
             note: "Câu hỏi chưa có trong tài liệu. Vui lòng liên hệ hotline 1900.545.436 nhánh 2." };
  }
  const urgencyNote = urgency === "urgent"
    ? "Khách đang rất gấp, ưu tiên hướng xử lý ngay." : "";
  const answer = await callLLM([
    { role: "system", content: `Bạn là chuyên viên CSKH Esale 10 năm kinh nghiệm. ${urgencyNote}
Dựa vào thông tin từ tài liệu, soạn câu trả lời thân thiện bằng tiếng Việt.
Xưng "em", gọi khách "Anh/Chị". Kết thúc bằng câu mời hỗ trợ thêm.` },
    { role: "user",   content: `Câu hỏi: ${question}\n\nThông tin từ tài liệu:\n${sr.content}` }
  ]);
  const escalate = /leo thang|cấp trên|gặp trực tiếp|1900/i.test(answer);
  return {
    answer,
    found_in_kb:  true,
    escalate,
    contact_info: escalate ? "1900.545.436 nhánh 2 | Zalo: 0903660469" : null
  };
}

// ─── HTTP Server ──────────────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", c => body += c);
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url    = req.url.split("?")[0];
  const method = req.method.toUpperCase();

  // Health check (bắt buộc theo AgentBase runtime contract)
  if (method === "GET" && url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "healthy", agent: "esale-support" }));
    return;
  }

  // Trả lời câu hỏi
  if (method === "POST" && url === "/invocations") {
    try {
      const raw  = await readBody(req);
      const body = JSON.parse(raw);
      const { question, urgency } = body;

      if (!question) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Thiếu trường 'question'" }));
        return;
      }

      const result = await answerQuestion(question, urgency);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(result, null, 2));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // Lưu Q&A mới (chỉ dùng nội bộ / quản lý)
  if (method === "POST" && url === "/save-answer") {
    try {
      const raw  = await readBody(req);
      const { question, answer } = JSON.parse(raw);
      if (!question || !answer) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Cần 'question' và 'answer'" }));
        return;
      }
      appendToDocx(KNOWLEDGE_BASE, question, answer);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, message: "Đã lưu vào Huong Dan.docx" }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, () => {
  console.log(`Esale Support Agent running on port ${PORT}`);
  console.log(`Model: ${getLLMConfig().model}`);
  console.log(`Knowledge base: ${KNOWLEDGE_BASE}`);
});
