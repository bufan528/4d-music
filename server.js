require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { Worker } = require('worker_threads');
const OpenAI = require('openai');

const app = express();
const PORT = process.env.PORT || 8000;

// ==========================================
// 安全配置
// ==========================================
const MAX_UPLOAD_SIZE = 20 * 1024 * 1024;
const NICKNAME_REGEX = /^[\u4e00-\u9fa5a-zA-Z0-9_\-]{1,20}$/;
const REQUIRED_TOKEN = process.env.API_TOKEN || '';

// CORS 允许来源：生产环境通过环境变量配置前端域名，多个用逗号分隔
// [回归说明] 未设置时保持放行（与历史行为一致，避免打断现网前端）；
// 生产环境会在启动日志里刷警告，仍强烈建议设置 CORS_ORIGINS
const ALLOWED_ORIGINS = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map(s => s.trim())
    : true;
if (process.env.NODE_ENV === 'production' && ALLOWED_ORIGINS === true) {
    console.warn('[安全警告] 生产环境未设置 CORS_ORIGINS，当前允许所有来源跨域调用');
}

// ==========================================
// 性能优化配置（针对 1G 内存服务器）
// ==========================================
const MAX_CONCURRENT_ANALYSIS = 1;
const MAX_QUEUE_LENGTH = 5;
const ANALYSIS_TIMEOUT_MS = 120000;

// 有效音高帧占比下限：低于该比例视为"没有唱"，直接拒绝而不是给出虚高分数
const MIN_VALID_PITCH_RATIO = 0.05;

// ==========================================
// 排行榜（修复 EISDIR bug）
// ==========================================
const LEADERBOARD_FILE = path.join(__dirname, 'leaderboard.json');

// 启动时检查：如果 leaderboard.json 意外变成了目录，删除它
if (fs.existsSync(LEADERBOARD_FILE) && fs.statSync(LEADERBOARD_FILE).isDirectory()) {
    console.warn('[Fix] leaderboard.json 是目录，删除重建');
    fs.rmSync(LEADERBOARD_FILE, { recursive: true, force: true });
}
if (!fs.existsSync(LEADERBOARD_FILE)) {
    fs.writeFileSync(LEADERBOARD_FILE, '{}', 'utf8');
}

const getLeaderboardData = () => {
    try {
        return JSON.parse(fs.readFileSync(LEADERBOARD_FILE, 'utf8'));
    } catch (e) {
        console.error("读取排行榜失败:", e.message);
        return {};
    }
};

const updateLeaderboard = (songId, nickname, totalScore, detailedScores) => {
    const data = getLeaderboardData();
    if (!data[songId]) data[songId] = [];

    data[songId].push({
        nickname,
        score: totalScore,
        details: detailedScores,
        date: new Date().toISOString()
    });

    data[songId].sort((a, b) => b.score - a.score);
    if (data[songId].length > 50) data[songId] = data[songId].slice(0, 50);

    try {
        // [可靠性] 先写临时文件再原子重命名，避免崩溃时排行榜 JSON 写一半损坏
        const tmpFile = LEADERBOARD_FILE + '.tmp';
        fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmpFile, LEADERBOARD_FILE);
    } catch (e) {
        console.error("写入排行榜失败:", e.message);
    }
};

// ==========================================
// Worker 线程池 + 请求队列
// ==========================================
let activeAnalysisCount = 0;
const analysisQueue = [];

function createAnalysisWorker(task) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(path.join(__dirname, 'analysisWorker.js'));
        const timeout = setTimeout(() => {
            worker.terminate();
            reject(new Error('分析超时，请缩短录音时间或稍后重试'));
        }, ANALYSIS_TIMEOUT_MS);

        worker.on('message', (msg) => {
            clearTimeout(timeout);
            worker.terminate();
            if (msg.success) resolve(msg.result);
            else reject(new Error(msg.error));
        });

        worker.on('error', (err) => {
            clearTimeout(timeout);
            reject(err);
        });

        worker.postMessage(task);
    });
}

async function processAnalysisQueue() {
    if (activeAnalysisCount >= MAX_CONCURRENT_ANALYSIS || analysisQueue.length === 0) return;

    activeAnalysisCount++;
    const item = analysisQueue.shift();

    try {
        const result = await createAnalysisWorker(item.task);
        item.resolve(result);
    } catch (e) {
        item.reject(e);
    } finally {
        activeAnalysisCount--;
        setImmediate(processAnalysisQueue);
    }
}

function enqueueAnalysis(task) {
    return new Promise((resolve, reject) => {
        if (analysisQueue.length >= MAX_QUEUE_LENGTH) {
            return reject(new Error('服务器繁忙，请稍后重试（队列已满）'));
        }
        analysisQueue.push({ task, resolve, reject });
        processAnalysisQueue();
    });
}

// ==========================================
// LLM 客户端复用（避免每次请求 new OpenAI）
// ==========================================
const DEFAULT_API_KEY = process.env.LLM_API_KEY || "";
const DEFAULT_BASE_URL = process.env.LLM_BASE_URL || "https://ark.cn-beijing.volces.com/api/v3";
const DEFAULT_MODEL = process.env.LLM_MODEL_NAME || "";

// LLM 客户端单例：只使用服务端配置的 key 和 baseURL，杜绝客户端覆盖导致的 SSRF/内存泄漏
let llmClient = null;
function getLLMClient() {
    if (!llmClient && DEFAULT_API_KEY) {
        llmClient = new OpenAI({ apiKey: DEFAULT_API_KEY, baseURL: DEFAULT_BASE_URL, timeout: 30000 });
    }
    return llmClient;
}

const callLLM = async (ctx, scores) => {
    // [安全加固] 完全使用服务端配置，不接受任何客户端传入的 key/base/model
    if (!DEFAULT_API_KEY || DEFAULT_API_KEY.length < 5) return "AI建议服务未连接。";

    const client = getLLMClient();
    if (!client) return "AI建议服务未连接。";

    const systemPrompt = `你是一位严厉但专业的声乐教授。请根据数据为学生提供训练建议。
    数据: 音准${scores.pitch}, 稳定性${scores.stability}, 技巧${scores.technique}, 情感${scores.emotion}, 共鸣${ctx.resonance_mode}, 评级${scores.rank}。
    输出要求: 3个建议板块(标题+内容+动作指令"听听...")。`;

    try {
        // [延迟优化] LLM 最多等15秒，超时直接降级，避免拖住整个 /analyze 响应
        const llmPromise = client.chat.completions.create({
            messages: [{ role: "system", content: systemPrompt }, { role: "user", content: "请给建议" }],
            model: DEFAULT_MODEL,
            temperature: 0.7,
            max_tokens: 400
        });
        // [回归修复] 竞速失败后后台请求仍在跑：挂载空 catch，避免 unhandledRejection 崩进程
        llmPromise.catch(() => {});
        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('LLM timeout')), 15000));
        const completion = await Promise.race([llmPromise, timeoutPromise]);
        return completion.choices[0].message.content;
    } catch (e) {
        console.error("AI Error:", e.message);
        return "AI连接失败";
    }
};

// ==========================================
// 歌曲库（异步初始化，不阻塞服务启动）
// ==========================================
const SONGS_METADATA = [
    { id: 'yicheng', filename: '一程山路[vocals].mp3', name: '一程山路' },
    { id: 'ruyuan', filename: '如愿[vocals].mp3', name: '如愿' },
    { id: 'xxy', filename: '小幸运[vocals].mp3', name: '小幸运' }
];

const VALID_SONG_IDS = new Set(SONGS_METADATA.map(s => s.id));
const referenceLibrary = new Map();
let isLibraryReady = false;

const initReferenceLibrary = async () => {
    console.log("[启动] 正在异步初始化歌曲库...");
    for (const song of SONGS_METADATA) {
        const p = path.resolve(__dirname, song.filename);
        if (fs.existsSync(p)) {
            const tmp = path.join(__dirname, 'processed', `ref_${song.id}.wav`);
            try {
                const { convertToWav, analyzeAudio } = require('./audioAnalysis');
                await convertToWav(p, tmp);
                const res = await analyzeAudio(tmp);
                referenceLibrary.set(song.id, {
                    pitch: res.time_series.pitch,
                    dynamics: res.time_series.dynamics,
                    axis: res.time_series.axis,
                    features: res.features
                });
                console.log(`[歌曲库] ${song.name} 加载完成`);
            } catch (e) {
                console.error(`[歌曲库] 加载 ${song.name} 失败:`, e.message);
            } finally {
                if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
            }
        } else {
            console.warn(`[歌曲库] 未找到 ${song.filename}：仓库不包含版权音频，请自行准备合法音频放到项目根目录`);
        }
    }
    isLibraryReady = true;
    console.log(`[歌曲库] 初始化完成，共 ${referenceLibrary.size} 首歌曲`);
};

// =========================================
//  中间件
// ==========================================
app.use((req, res, next) => {
    // [安全修复] 日志脱敏：避免 token 等敏感参数随 URL 落到访问日志里
    const safeUrl = String(req.originalUrl || req.url)
        .replace(/([?&](?:token|api_key|apikey|key)=)[^&]*/gi, '$1***');
    console.log(`[${new Date().toLocaleTimeString()}] ${req.method} ${safeUrl}`);
    next();
});

app.use(cors({ origin: ALLOWED_ORIGINS }));
// [安全优化] 最小安全头（无新增依赖）：防 MIME 嗅探 + 防 clickjacking
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
});
// [安全优化] /analyze 简易 per-IP 限流：10分钟窗口最多30次，防单人刷满队列
const ANALYZE_RATE_WINDOW_MS = 10 * 60 * 1000;
const ANALYZE_RATE_MAX = 30;
const analyzeRateMap = new Map();
setInterval(() => {
    const now = Date.now();
    for (const [ip, rec] of analyzeRateMap) {
        if (now - rec.start > ANALYZE_RATE_WINDOW_MS) analyzeRateMap.delete(ip);
    }
}, 60 * 1000).unref();
const analyzeRateLimit = (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let rec = analyzeRateMap.get(ip);
    if (!rec || now - rec.start > ANALYZE_RATE_WINDOW_MS) {
        rec = { start: now, count: 0 };
        analyzeRateMap.set(ip, rec);
    }
    rec.count++;
    if (rec.count > ANALYZE_RATE_MAX) {
        return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
    }
    next();
};
app.use(express.json());

// ==========================================
// 上传配置
// ==========================================
const ALLOWED_AUDIO_EXT = new Set(['.webm', '.wav', '.mp3', '.m4a', '.ogg', '.opus', '.flac']);
const upload = multer({
    dest: 'uploads/',
    limits: { fileSize: MAX_UPLOAD_SIZE },
    // [性能优化] 非音频文件在入口直接拒绝，省掉一次 ffmpeg 转码 + YIN 全量计算
    fileFilter: (req, file, cb) => {
        const name = String(file.originalname || '').toLowerCase();
        const okExt = [...ALLOWED_AUDIO_EXT].some(ext => name.endsWith(ext));
        const okMime = !file.mimetype || file.mimetype.startsWith('audio/') ||
            file.mimetype === 'video/webm' || file.mimetype === 'application/octet-stream';
        if (okExt || okMime) cb(null, true);
        else cb(new Error('仅支持音频文件（webm/wav/mp3/m4a/ogg/flac）'));
    }
});
['uploads', 'processed', 'public'].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// ==========================================
// API 路由
// ==========================================
const pkg = require('./package.json');
app.get('/version', (req, res) => {
    res.send(`Backend v${pkg.version} (Security + Async Init + LLM Pool Optimized) is running!`);
});

app.get('/health', (req, res) => {
    res.json({
        status: isLibraryReady ? 'ok' : 'loading',
        libraryReady: isLibraryReady,
        activeAnalysis: activeAnalysisCount,
        queueLength: analysisQueue.length,
        maxConcurrent: MAX_CONCURRENT_ANALYSIS,
        maxQueue: MAX_QUEUE_LENGTH,
        uptime: process.uptime(),
        memory: process.memoryUsage()
    });
});

app.get('/leaderboard', (req, res) => {
    const songId = req.query.songId;
    const data = getLeaderboardData();
    if (songId) {
        return res.json({ success: true, data: data[songId] || [] });
    }
    res.json({ success: true, data });
});

// --- 核心分析接口 ---
app.post('/analyze', analyzeRateLimit, upload.single('file'), async (req, res) => {
    // 歌曲库未就绪时返回友好提示
    if (!isLibraryReady) {
        return res.status(503).json({ error: '服务正在初始化歌曲库，请稍后重试（约10秒）' });
    }

    // API Token 校验
    if (REQUIRED_TOKEN) {
        // [安全修复] 只接受请求头传递，杜绝 token 出现在 URL 和访问日志中
        const token = req.headers['x-api-token'];
        if (token !== REQUIRED_TOKEN) {
            return res.status(401).json({ error: '未授权：缺少或无效的 API Token' });
        }
    }

    if (!req.file) return res.status(400).json({ error: 'No file' });

    const rawNickname = (req.body.nickname || 'guest').trim();
    if (!NICKNAME_REGEX.test(rawNickname)) {
        return res.status(400).json({ error: '昵称只能包含中英文、数字、下划线或短横线，长度1-20个字符' });
    }
    const nickname = rawNickname;

    const songId = req.body.songId || 'yicheng';
    if (!VALID_SONG_IDS.has(songId)) {
        return res.status(400).json({ error: '无效的歌曲ID' });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    // [回归修复] 秒级时间戳 + 随机后缀：同昵称同歌曲同1秒内连传两次不会撞到同一个 wav
    const randSuffix = Math.random().toString(36).slice(2, 7);
    const targetFilename = `${nickname}_${songId}_${timestamp}_${randSuffix}.wav`;
    const inputPath = req.file.path;
    const outputPath = path.join(__dirname, 'processed', targetFilename);
    const refData = referenceLibrary.get(songId);

    if (!refData) {
        return res.status(500).json({ error: '参考音频未加载：仓库不包含演示歌曲音频，请将合法音频放到服务端项目根目录并重启（或修改 SONGS_METADATA 使用自己的曲目）' });
    }

    try {
        // [安全] 昵称是用户输入：去换行防日志注入
        console.log(`[处理] 用户: ${nickname.replace(/[\r\n]/g, '')}, 歌曲: ${songId}, 队列: ${analysisQueue.length}, 活跃: ${activeAnalysisCount}`);

        const analysisResult = await enqueueAnalysis({
            inputPath,
            outputPath,
            songId,
            refData: {
                pitch: refData.pitch,
                dynamics: refData.dynamics,
                axis: refData.axis,
                features: refData.features
            }
        });

        const responseData = {
            success: true,
            time_series: {
                axis: analysisResult.time_series.axis,
                user_pitch: analysisResult.time_series.pitch,
                dynamics: analysisResult.time_series.dynamics,
                standard_pitch: []
            },
            scores: {},
            cavity_data: analysisResult.features.resonance,
            detailed_analysis: null,
            ai_comment: ""
        };

        // [正确性修复] 没有唱就不能给分：此前静音输入照样拿到 rhythm/stability 满分和 70+ 总分
        const validPitchFrames = analysisResult.features.validPitchFrames || 0;
        const totalFrames = analysisResult.features.totalFrames || 0;
        const validRatio = totalFrames > 0 ? validPitchFrames / totalFrames : 0;
        if (validRatio < MIN_VALID_PITCH_RATIO) {
            console.warn(`[拒绝] ${nickname} 有效音高帧 ${validPitchFrames}/${totalFrames} (${(validRatio * 100).toFixed(1)}%)，判定未检测到人声`);
            return res.status(422).json({
                error: '未检测到有效人声，请确认麦克风已开启并对着话筒演唱后重试',
                validPitchFrames: validPitchFrames,
                totalFrames: totalFrames
            });
        }

        if (analysisResult.aligned && analysisResult.scoreResult) {
            const aligned = analysisResult.aligned;
            const scoreResult = analysisResult.scoreResult;
            const diagnosis = analysisResult.diagnosis;

            responseData.time_series.user_pitch = aligned.pitch;
            responseData.time_series.dynamics = aligned.dynamics;
            responseData.time_series.standard_pitch = refData.pitch;

            responseData.scores = {
                pitch: scoreResult.details.pitch,                                    // 音准
                rhythm: aligned.rhythmScore,                                          // 节奏
                stability: scoreResult.details.stability,                             // 稳定性
                tone: Math.min(100, Math.round(analysisResult.features.resonance.head * 100)), // 音色/头腔共鸣
                tension: Math.min(100, Math.round(analysisResult.features.resonance.chest * 100)), // 张力/胸腔支撑
                technique: scoreResult.details.technique,                             // 技巧/颤音
                articulation: scoreResult.details.articulation,                       // 咬字/清晰度
                range: scoreResult.details.range,                                     // 音域
                emotion: scoreResult.details.emotion,                                 // 情感表现力
                rank: scoreResult.rank
            };

            responseData.detailed_analysis = diagnosis;
            responseData.lag_correction = aligned.lag;

            const totalScore = Math.round(
                (responseData.scores.pitch * 0.4) +
                (responseData.scores.rhythm * 0.2) +
                (responseData.scores.emotion * 0.2) +
                (responseData.scores.stability * 0.2)
            );

            updateLeaderboard(songId, nickname, totalScore, {
                pitch: responseData.scores.pitch,
                rhythm: responseData.scores.rhythm,
                rank: scoreResult.rank
            });

            const resMode = analysisResult.features.resonance.head > 0.6 ? "头腔主导" :
                (analysisResult.features.resonance.chest > 0.6 ? "胸腔主导" : "混合共鸣");
            const llmContext = {
                key_offset: scoreResult.details.keyOffset,
                jitter_val: (analysisResult.features.jitter * 100).toFixed(2),
                vibrato_detected: analysisResult.features.vibrato > 10,
                resonance_mode: resMode
            };

            responseData.ai_comment = await callLLM(llmContext, responseData.scores);
        } else {
            responseData.scores = { pitch: 0, rhythm: 0, stability: 0, rank: '?' };
            responseData.ai_comment = "未找到歌曲标准数据。";
        }

        if (responseData.scores.pitch !== undefined) {
            responseData.radar_data = [
                responseData.scores.pitch, responseData.scores.rhythm, responseData.scores.stability,
                responseData.scores.tone, responseData.scores.tension, responseData.scores.technique,
                responseData.scores.articulation, responseData.scores.range, responseData.scores.emotion
            ];
        }

        res.json(responseData);

    } catch (e) {
        console.error("Process Error:", e.message);
        const isBusy = e.message.includes('队列已满') || e.message.includes('超时');
        res.status(isBusy ? 503 : 500).json({ error: e.message });
    } finally {
        try { if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath); } catch (e) { }
        // [回归修复] worker 超时被 terminate 时 processed 下的 wav 没人删，这里兜底
        try { if (typeof outputPath !== 'undefined' && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (e) { }
    }
});

// [回归修复] 文件过滤/超限等错误统一吐 JSON（否则 Express 默认回 HTML，前端解析失败）
app.use((err, req, res, next) => {
    if (!err) return next();
    const msg = err.message || '上传失败';
    if (msg.includes('仅支持音频文件')) return res.status(400).json({ error: msg });
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: '文件超过20MB限制' });
    return res.status(500).json({ error: msg });
});

// 静态文件：只暴露 public 目录，不暴露源代码
app.use(express.static(path.join(__dirname, 'public')));

// ==========================================
// 启动服务（先启动 HTTP，再异步加载歌曲库）
// ==========================================
const server = app.listen(PORT, () => {
    console.log(`[启动] Server running on port ${PORT}`);
    console.log(`[配置] 并发=${MAX_CONCURRENT_ANALYSIS}, 队列=${MAX_QUEUE_LENGTH}, 超时=${ANALYSIS_TIMEOUT_MS / 1000}s`);
    console.log(`[安全] CORS=${ALLOWED_ORIGINS === true ? 'all' : ALLOWED_ORIGINS.join(',')}, 上传限制=${MAX_UPLOAD_SIZE / 1024 / 1024}MB`);
    // 异步初始化歌曲库，不阻塞服务
    initReferenceLibrary();
});

// 优雅关闭
const gracefulShutdown = (signal) => {
    console.log(`\n[关闭] 收到 ${signal}，正在优雅关闭...`);
    server.close(() => {
        console.log('[关闭] HTTP 服务器已关闭');
        process.exit(0);
    });
    // 10秒后强制退出
    setTimeout(() => {
        console.error('[关闭] 超时，强制退出');
        process.exit(1);
    }, 10000);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
