const path = require('path');
const fs = require('fs');
const express = require('express');
const dotenv = require('dotenv');
const { DatabaseSync } = require('node:sqlite');

dotenv.config({ path: path.join(__dirname, '.env') });

const PORT = Number.parseInt(process.env.PORT || '8765', 10);
const app = express();

app.use(express.json({ limit: '8mb' }));

const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const dbPath = process.env.DB_PATH || path.join(dataDir, 'projects.db');
const db = new DatabaseSync(dbPath);

db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);

function nowISO() {
  return new Date().toISOString();
}

function normalizeApiUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  const cleaned = trimmed.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(cleaned)) return cleaned;
  if (/\/v1$/i.test(cleaned)) return `${cleaned}/chat/completions`;
  return cleaned;
}

function providerConfig(provider, body = {}) {
  const p = String(provider || process.env.DEFAULT_AI_PROVIDER || 'deepseek').trim();

  if (p === 'deepseek') {
    return {
      provider: p,
      url: normalizeApiUrl(process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1/chat/completions'),
      model: String(body.model || process.env.DEEPSEEK_MODEL || 'deepseek-chat').trim(),
      apiKey: String(process.env.DEEPSEEK_API_KEY || '').trim(),
    };
  }

  if (p === 'openai') {
    return {
      provider: p,
      url: normalizeApiUrl(process.env.OPENAI_API_URL || 'https://api.openai.com/v1/chat/completions'),
      model: String(body.model || process.env.OPENAI_MODEL || 'gpt-4o-mini').trim(),
      apiKey: String(process.env.OPENAI_API_KEY || '').trim(),
    };
  }

  if (p === 'custom') {
    return {
      provider: p,
      url: normalizeApiUrl(body.apiUrl || process.env.CUSTOM_API_URL || ''),
      model: String(body.model || process.env.CUSTOM_MODEL || '').trim(),
      apiKey: String(process.env.CUSTOM_API_KEY || process.env.AI_API_KEY || '').trim(),
    };
  }

  return {
    provider: p,
    url: '',
    model: '',
    apiKey: '',
  };
}

function readProjectRow(row) {
  if (!row) return null;
  let parsed = {};
  try {
    parsed = JSON.parse(row.data_json || '{}');
  } catch {
    parsed = {};
  }
  return {
    id: row.id,
    name: row.name,
    data: parsed,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, time: nowISO() });
});

app.post('/api/ai/chat', async (req, res) => {
  try {
    const prompt = String(req.body?.prompt || '').trim();
    const systemMsg = String(
      req.body?.systemMsg ||
      '你是一个游戏关卡设计专家。你必须只返回JSON格式的数据，不要返回任何其他内容。'
    ).trim();

    if (!prompt) {
      return res.status(400).json({ error: 'prompt 不能为空' });
    }

    const provider = String(req.body?.provider || 'deepseek').trim();
    if (provider === 'builtin') {
      return res.status(400).json({ error: 'builtin 模式应由前端本地生成，不走服务端AI网关' });
    }

    const cfg = providerConfig(provider, req.body || {});

    if (!cfg.url) {
      return res.status(400).json({ error: `提供商 ${provider} 缺少 API URL` });
    }
    if (!cfg.model) {
      return res.status(400).json({ error: `提供商 ${provider} 缺少模型名` });
    }
    if (!cfg.apiKey) {
      return res.status(400).json({ error: `提供商 ${provider} 未在服务器环境变量配置 API Key` });
    }

    const payload = {
      model: cfg.model,
      messages: [
        { role: 'system', content: systemMsg },
        { role: 'user', content: prompt },
      ],
      temperature: Number.isFinite(Number(req.body?.temperature)) ? Number(req.body.temperature) : 0.7,
      max_tokens: Number.isFinite(Number(req.body?.max_tokens)) ? Number(req.body.max_tokens) : 4096,
    };

    const upstreamResp = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(payload),
    });

    const rawText = await upstreamResp.text();
    let upstreamData = null;
    try {
      upstreamData = JSON.parse(rawText);
    } catch {
      upstreamData = { raw: rawText };
    }

    if (!upstreamResp.ok) {
      return res.status(upstreamResp.status).json({
        error: upstreamData?.error?.message || upstreamData?.message || `上游模型请求失败（${upstreamResp.status})`,
      });
    }

    const content =
      upstreamData?.choices?.[0]?.message?.content ||
      upstreamData?.output_text ||
      upstreamData?.reply ||
      '';

    return res.json({
      provider: cfg.provider,
      model: cfg.model,
      content,
      usage: upstreamData?.usage || {},
      raw: upstreamData,
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'AI 网关内部错误' });
  }
});

app.get('/api/projects', (_req, res) => {
  const rows = db.prepare(`
    SELECT id, name, created_at, updated_at
    FROM projects
    ORDER BY datetime(updated_at) DESC, id DESC
    LIMIT 200
  `).all();
  const projects = rows.map(r => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
  res.json({ projects });
});

app.get('/api/projects/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: '项目ID无效' });

  const row = db.prepare(`
    SELECT id, name, data_json, created_at, updated_at
    FROM projects
    WHERE id = ?
  `).get(id);

  if (!row) return res.status(404).json({ error: '项目不存在' });
  res.json({ project: readProjectRow(row) });
});

app.post('/api/projects', (req, res) => {
  const name = String(req.body?.name || '未命名项目').trim();
  const data = req.body?.data;

  if (!data || typeof data !== 'object') {
    return res.status(400).json({ error: '项目 data 必须是对象' });
  }

  const ts = nowISO();
  const result = db.prepare(`
    INSERT INTO projects (name, data_json, created_at, updated_at)
    VALUES (?, ?, ?, ?)
  `).run(name || '未命名项目', JSON.stringify(data), ts, ts);

  const row = db.prepare(`
    SELECT id, name, data_json, created_at, updated_at
    FROM projects
    WHERE id = ?
  `).get(result.lastInsertRowid);

  res.status(201).json({ project: readProjectRow(row) });
});

app.put('/api/projects/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: '项目ID无效' });

  const existed = db.prepare('SELECT id FROM projects WHERE id = ?').get(id);
  if (!existed) return res.status(404).json({ error: '项目不存在' });

  const name = String(req.body?.name || '未命名项目').trim();
  const data = req.body?.data;

  if (!data || typeof data !== 'object') {
    return res.status(400).json({ error: '项目 data 必须是对象' });
  }

  const ts = nowISO();
  db.prepare(`
    UPDATE projects
    SET name = ?, data_json = ?, updated_at = ?
    WHERE id = ?
  `).run(name || '未命名项目', JSON.stringify(data), ts, id);

  const row = db.prepare(`
    SELECT id, name, data_json, created_at, updated_at
    FROM projects
    WHERE id = ?
  `).get(id);

  res.json({ project: readProjectRow(row) });
});

app.delete('/api/projects/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: '项目ID无效' });

  const result = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  if (result.changes === 0) return res.status(404).json({ error: '项目不存在' });
  res.json({ ok: true });
});

app.use(express.static(__dirname));

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'level-topology-editor.html'));
});

app.listen(PORT, () => {
  console.log(`[P0] Server running at http://127.0.0.1:${PORT}`);
  console.log(`[P0] SQLite DB: ${dbPath}`);
});
