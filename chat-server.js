const http    = require("http");
const https   = require("https");
const fs      = require("fs");
const path    = require("path");
const url     = require("url");
const ExcelJS = require("exceljs");

const TICKET_FILE = path.join(__dirname, "DS ticket.xlsx");

async function saveTicketLocal(customerName, customerPhone, question) {
  const wb = new ExcelJS.Workbook();
  let sheet;
  if (fs.existsSync(TICKET_FILE)) {
    await wb.xlsx.readFile(TICKET_FILE);
    sheet = wb.worksheets[0];
  } else {
    sheet = wb.addWorksheet("Danh sach Ticket");
    sheet.addRow(["DANH SÁCH TICKET ESALE"]);
    const hdr = sheet.addRow(["STT","NGÀY/THÁNG","SỐ ĐIỆN THOẠI","HỌ TÊN ĐẠI LÝ","NỘI DUNG HỖ TRỢ","TRONG GIỜ LÀM","NGOÀI GIỜ LÀM"]);
    hdr.font = { bold: true };
  }
  const dataRows = sheet.lastRow ? Math.max(0, sheet.lastRow.number - 2) : 0;
  const today = new Date().toLocaleDateString("vi-VN");
  sheet.addRow([dataRows + 1, today, customerPhone, customerName, question, "", ""]);
  await wb.xlsx.writeFile(TICKET_FILE);
}

const PORT     = 3000;
const ENDPOINT = "endpoint-eac16afb-a08d-4f5a-b397-3a94562e4f47.agentbase-runtime.aiplatform.vngcloud.vn";

http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");

  if (req.method === "GET" && req.url === "/") {
    const html = fs.readFileSync(path.join(__dirname, "chat.html"), "utf8")
      .replace(/fetch\(ENDPOINT \+ "\/invocations"/, 'fetch("/proxy/invocations"')
      .replace(/fetch\(ENDPOINT \+ "\/save-ticket"/, 'fetch("/proxy/save-ticket"')
      .replace(/const ENDPOINT = "[^"]+";/, 'const ENDPOINT = "";');
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(html);
  }

  if (req.method === "POST" && req.url === "/proxy/save-ticket") {
    let body = "";
    req.on("data", c => body += c);
    req.on("end", async () => {
      try {
        const { customer_name, customer_phone, question } = JSON.parse(body);
        if (!customer_name || !customer_phone || !question) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "Thiếu thông tin" }));
        }
        await saveTicketLocal(customer_name, customer_phone, question);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ success: true }));
      } catch(e) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/proxy/invocations") {
    let body = "";
    req.on("data", c => body += c);
    req.on("end", () => {
      const opt = {
        hostname: ENDPOINT,
        path: "/invocations",
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
      };
      const proxy = https.request(opt, r => {
        let d = "";
        r.on("data", c => d += c);
        r.on("end", () => {
          res.writeHead(r.statusCode, { "Content-Type": "application/json" });
          res.end(d);
        });
      });
      proxy.on("error", e => { res.writeHead(502); res.end(JSON.stringify({ error: e.message })); });
      proxy.write(body); proxy.end();
    });
    return;
  }

  res.writeHead(404); res.end("Not found");
}).listen(PORT, () => {
  console.log(`Chat UI: http://localhost:${PORT}`);
});
