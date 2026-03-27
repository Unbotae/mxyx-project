const fs = require("fs");
const path = require("path");
const http = require("http");

let express;
let cors;
let socketIo;

try {
  express = require("express");
  cors = require("cors");
  socketIo = require("socket.io");
} catch (error) {
  console.error("缺少依赖，请先安装依赖：npm install express socket.io cors");
  process.exit(1);
}

const app = express();
const server = http.createServer(app);
const { Server } = socketIo;
const io = new Server(server, {
  cors: {
    origin: "*"
  }
});

const PORT = 3000;
const WEB_DIR = path.join(__dirname, "..", "web");
const QUESTIONS_FILE = path.join(__dirname, "questions.json");
const ADMIN_CONFIG_FILE = path.join(__dirname, "admin-config.json");

app.use(cors());
app.use(express.json());
app.use(express.static(WEB_DIR));

const rooms = {};
const adminSessions = {};

function readJsonFile(filePath, fallbackValue) {
  try {
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, JSON.stringify(fallbackValue, null, 2), "utf8");
      return fallbackValue;
    }
    const text = fs.readFileSync(filePath, "utf8");
    return JSON.parse(text);
  } catch (error) {
    console.error(`读取文件失败: ${filePath}`, error);
    return fallbackValue;
  }
}

function writeJsonFile(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function loadQuestions() {
  return readJsonFile(QUESTIONS_FILE, []);
}

function saveQuestions(questions) {
  writeJsonFile(QUESTIONS_FILE, questions);
}

function loadAdminConfig() {
  return readJsonFile(ADMIN_CONFIG_FILE, {
    username: "admin",
    password: "Admin123456"
  });
}

function generateId(prefix = "") {
  return `${prefix}${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

function generateRoomId() {
  let roomId = "";
  do {
    roomId = String(Math.floor(100000 + Math.random() * 900000));
  } while (rooms[roomId]);
  return roomId;
}

function shuffle(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function getEnabledQuestions() {
  return loadQuestions().filter((item) => item.enabled);
}

function getRoom(roomId) {
  return rooms[roomId] || null;
}

function getPlayer(room, playerId) {
  if (!room || !playerId) {
    return null;
  }
  return room.players.find((item) => item.id === playerId) || null;
}

function getHost(room) {
  if (!room) {
    return null;
  }
  return room.players.find((item) => item.id === room.hostId) || null;
}

function ensureRoomExists(roomId) {
  const room = getRoom(roomId);
  if (!room) {
    throw new Error("房间不存在");
  }
  return room;
}

function ensurePlayerExists(room, playerId) {
  const player = getPlayer(room, playerId);
  if (!player) {
    throw new Error("玩家不存在");
  }
  return player;
}

function clearNextRoundTimer(room) {
  if (room.nextRoundTimer) {
    clearTimeout(room.nextRoundTimer);
    room.nextRoundTimer = null;
  }
}

function clearQuestionVoteTimer(room) {
  if (room.questionVoteTimer) {
    clearTimeout(room.questionVoteTimer);
    room.questionVoteTimer = null;
  }
}

function createEmptyRound() {
  return {
    roundNumber: 0,
    questionId: "",
    questionContent: "",
    descriptions: {},
    numbers: {},
    orderedPlayerIds: [],
    controllerPlayerId: "",
    controlRequest: null,
    result: null,
    autoNextRoundAt: null,
    continueVotes: {},
    questionVoting: {
      options: [],
      votes: {},
      playerVotes: {},
      endsAt: null,
      selectedQuestionId: ""
    }
  };
}

function createRoom(nickname) {
  const roomId = generateRoomId();
  const playerId = generateId("p_");

  rooms[roomId] = {
    roomId,
    hostId: playerId,
    status: "waiting",
    createdAt: Date.now(),
    players: [
      {
        id: playerId,
        nickname,
        ready: false,
        online: true,
        socketId: "",
        joinedAt: Date.now()
      }
    ],
    round: createEmptyRound(),
    chatMessages: []
  };

  return { roomId, playerId };
}

function joinRoom(roomId, nickname, existingPlayerId = "") {
  const room = ensureRoomExists(roomId);

  let player = existingPlayerId ? getPlayer(room, existingPlayerId) : null;

  if (player) {
    player.nickname = nickname || player.nickname;
    player.online = true;
    return { roomId, playerId: player.id };
  }

  const sameNicknamePlayer = room.players.find((item) => item.nickname === nickname);
  if (sameNicknamePlayer) {
    throw new Error("房间内已存在同名玩家，请更换昵称");
  }

  if (room.status !== "waiting") {
    throw new Error("游戏已经开始，当前不能加入新玩家");
  }

  const playerId = generateId("p_");
  room.players.push({
    id: playerId,
    nickname,
    ready: false,
    online: true,
    socketId: "",
    joinedAt: Date.now()
  });

  return { roomId, playerId };
}

function chooseRandomController(room) {
  const onlinePlayers = room.players.filter((item) => item.online);
  const candidates = onlinePlayers.length > 0 ? onlinePlayers : room.players;
  if (!candidates.length) {
    return "";
  }
  const index = Math.floor(Math.random() * candidates.length);
  return candidates[index].id;
}

function buildSortingCards(room) {
  const orderedIds = room.round.orderedPlayerIds;
  return orderedIds.map((playerId, index) => {
    const player = getPlayer(room, playerId);
    return {
      playerId,
      position: index + 1,
      nickname: player ? player.nickname : "未知玩家",
      description: room.round.descriptions[playerId] || ""
    };
  });
}

function buildResultCards(room) {
  return room.round.orderedPlayerIds.map((playerId, index) => {
    const player = getPlayer(room, playerId);
    return {
      playerId,
      position: index + 1,
      nickname: player ? player.nickname : "未知玩家",
      description: room.round.descriptions[playerId] || "",
      number: room.round.numbers[playerId]
    };
  });
}

function buildQuestionVotingState(room, playerId) {
  const voting = room.round.questionVoting || {
    options: [],
    votes: {},
    playerVotes: {},
    endsAt: null,
    selectedQuestionId: ""
  };

  return {
    options: voting.options.map((item) => ({
      id: item.id,
      content: item.content,
      votes: voting.votes[item.id] || 0
    })),
    endsAt: voting.endsAt,
    selectedQuestionId: voting.selectedQuestionId || "",
    myVotedQuestionId: voting.playerVotes[playerId] || ""
  };
}

function buildRoomStateForPlayer(room, playerId) {
  const me = getPlayer(room, playerId);
  const host = getHost(room);

  return {
    roomId: room.roomId,
    status: room.status,
    hostId: room.hostId,
    hostNickname: host ? host.nickname : "",
    players: room.players.map((item) => ({
      id: item.id,
      nickname: item.nickname,
      ready: item.ready,
      online: item.online,
      isHost: item.id === room.hostId,
      hasSubmittedDescription: !!room.round.descriptions[item.id],
      hasContinued: !!room.round.continueVotes[item.id]
    })),
    round: {
      roundNumber: room.round.roundNumber,
      questionContent: room.round.questionContent,
      questionVoting: buildQuestionVotingState(room, playerId),
      controllerPlayerId: room.round.controllerPlayerId,
      controllerNickname: getPlayer(room, room.round.controllerPlayerId)
        ? getPlayer(room, room.round.controllerPlayerId).nickname
        : "",
      controlRequest: room.round.controlRequest
        ? {
            applicantPlayerId: room.round.controlRequest.applicantPlayerId,
            applicantNickname: getPlayer(room, room.round.controlRequest.applicantPlayerId)
              ? getPlayer(room, room.round.controlRequest.applicantPlayerId).nickname
              : "",
            status: room.round.controlRequest.status
          }
        : null,
      sortingCards: buildSortingCards(room),
      resultCards: room.status === "result" ? buildResultCards(room) : [],
      result: room.round.result,
      autoNextRoundAt: room.round.autoNextRoundAt
    },
    chatMessages: room.chatMessages.slice(-50),
    me: {
      playerId: me ? me.id : "",
      nickname: me ? me.nickname : "",
      isHost: me ? me.id === room.hostId : false,
      isController: me ? me.id === room.round.controllerPlayerId : false,
      ownNumber:
        room.status === "describing" ||
        room.status === "sorting" ||
        room.status === "result"
          ? room.round.numbers[playerId] || null
          : null
    }
  };
}

function emitRoomState(roomId) {
  const room = getRoom(roomId);
  if (!room) {
    return;
  }

  room.players.forEach((player) => {
    if (player.socketId) {
      const payload = buildRoomStateForPlayer(room, player.id);
      io.to(player.socketId).emit("room_state", payload);
    }
  });
}

function pickRandomQuestions(count) {
  const enabledQuestions = getEnabledQuestions();
  if (enabledQuestions.length < count) {
    throw new Error(`可用题目不足 ${count} 道，请先在后台补充并启用题目`);
  }
  return shuffle(enabledQuestions).slice(0, count);
}

function startQuestionVoting(room) {
  clearNextRoundTimer(room);
  clearQuestionVoteTimer(room);

  const options = pickRandomQuestions(3);

  room.round = {
    roundNumber: room.round.roundNumber + 1,
    questionId: "",
    questionContent: "",
    descriptions: {},
    numbers: {},
    orderedPlayerIds: [],
    controllerPlayerId: "",
    controlRequest: null,
    result: null,
    autoNextRoundAt: null,
    continueVotes: {},
    questionVoting: {
      options: options.map((item) => ({
        id: item.id,
        content: item.content
      })),
      votes: Object.fromEntries(options.map((item) => [item.id, 0])),
      playerVotes: {},
      endsAt: Date.now() + 10000,
      selectedQuestionId: ""
    }
  };

  room.status = "question_voting";
  room.players.forEach((player) => {
    player.ready = false;
  });

  emitRoomState(room.roomId);

  room.questionVoteTimer = setTimeout(() => {
    try {
      finalizeQuestionVoting(room);
    } catch (error) {
      emitRoomState(room.roomId);
    }
  }, 10000);
}

function finalizeQuestionVoting(room) {
  clearQuestionVoteTimer(room);

  if (room.status !== "question_voting") {
    return;
  }

  const voting = room.round.questionVoting;
  const options = voting.options || [];

  if (!options.length) {
    throw new Error("本轮没有可投票题目");
  }

  let maxVotes = -1;
  const winners = [];

  options.forEach((item) => {
    const count = voting.votes[item.id] || 0;
    if (count > maxVotes) {
      maxVotes = count;
      winners.length = 0;
      winners.push(item);
    } else if (count === maxVotes) {
      winners.push(item);
    }
  });

  const selected = winners[Math.floor(Math.random() * winners.length)];
  voting.selectedQuestionId = selected.id;

  const shuffledNumbers = shuffle(Array.from({ length: 100 }, (_, index) => index + 1));
  const numbers = {};
  const orderedPlayerIds = [];

  room.players.forEach((player, index) => {
    numbers[player.id] = shuffledNumbers[index];
    orderedPlayerIds.push(player.id);
  });

  room.round.questionId = selected.id;
  room.round.questionContent = selected.content;
  room.round.numbers = numbers;
  room.round.orderedPlayerIds = orderedPlayerIds;
  room.round.descriptions = {};
  room.round.controllerPlayerId = "";
  room.round.controlRequest = null;
  room.round.result = null;
  room.round.autoNextRoundAt = null;
  room.round.continueVotes = {};

  room.status = "describing";
  emitRoomState(room.roomId);
}

function moveToSorting(room) {
  room.status = "sorting";
  room.round.controllerPlayerId = chooseRandomController(room);
  room.round.controlRequest = null;
  emitRoomState(room.roomId);
}

function checkAllDescriptionsSubmitted(room) {
  return room.players.every((player) => !!room.round.descriptions[player.id]);
}

function checkAllOnlinePlayersContinued(room) {
  const onlinePlayers = room.players.filter((item) => item.online);
  if (!onlinePlayers.length) {
    return false;
  }
  return onlinePlayers.every((item) => !!room.round.continueVotes[item.id]);
}

function settleRound(room) {
  const ordered = room.round.orderedPlayerIds;
  let success = true;
  let failIndex = -1;

  for (let i = 0; i < ordered.length - 1; i += 1) {
    const current = room.round.numbers[ordered[i]];
    const next = room.round.numbers[ordered[i + 1]];
    if (!(current < next)) {
      success = false;
      failIndex = i;
      break;
    }
  }

  room.status = "result";
  room.round.result = {
    success,
    failIndex,
    message: success
      ? "本轮成功，排序正确"
      : "游戏失败，当前排序未按数字从小到大排列"
  };
  room.round.autoNextRoundAt = null;
  room.round.continueVotes = {};

  emitRoomState(room.roomId);
}

function reassignHostIfNeeded(room) {
  const currentHost = getHost(room);
  if (currentHost && currentHost.online) {
    return;
  }

  const onlinePlayer = room.players.find((item) => item.online);
  if (onlinePlayer) {
    room.hostId = onlinePlayer.id;
  } else if (room.players.length > 0) {
    room.hostId = room.players[0].id;
  }
}

function cleanupRoomIfEmpty(roomId) {
  const room = getRoom(roomId);
  if (!room) {
    return;
  }

  const onlineCount = room.players.filter((item) => item.online).length;
  if (onlineCount === 0) {
    clearNextRoundTimer(room);
    clearQuestionVoteTimer(room);
    delete rooms[roomId];
  }
}

function requireAdminSession(req, res, next) {
  const token = req.headers["x-admin-token"] || req.query.token;
  if (!token || !adminSessions[token]) {
    return res.status(401).json({ success: false, message: "未登录或登录已失效" });
  }
  next();
}

app.post("/api/create-room", (req, res) => {
  try {
    const nickname = String(req.body.nickname || "").trim();
    if (!nickname) {
      return res.status(400).json({ success: false, message: "昵称不能为空" });
    }

    const result = createRoom(nickname);
    return res.json({ success: true, data: result });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || "创建房间失败" });
  }
});

app.post("/api/join-room", (req, res) => {
  try {
    const roomId = String(req.body.roomId || "").trim();
    const nickname = String(req.body.nickname || "").trim();
    const playerId = String(req.body.playerId || "").trim();

    if (!roomId) {
      return res.status(400).json({ success: false, message: "房间号不能为空" });
    }
    if (!nickname) {
      return res.status(400).json({ success: false, message: "昵称不能为空" });
    }

    const result = joinRoom(roomId, nickname, playerId);
    return res.json({ success: true, data: result });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message || "加入房间失败" });
  }
});

app.get("/api/room/:roomId", (req, res) => {
  try {
    const roomId = String(req.params.roomId || "").trim();
    const playerId = String(req.query.playerId || "").trim();
    const room = ensureRoomExists(roomId);
    ensurePlayerExists(room, playerId);
    return res.json({
      success: true,
      data: buildRoomStateForPlayer(room, playerId)
    });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message || "获取房间信息失败" });
  }
});

app.post("/api/room/:roomId/ready", (req, res) => {
  try {
    const roomId = String(req.params.roomId || "").trim();
    const playerId = String(req.body.playerId || "").trim();
    const ready = !!req.body.ready;

    const room = ensureRoomExists(roomId);
    const player = ensurePlayerExists(room, playerId);

    if (room.status !== "waiting") {
      return res.status(400).json({ success: false, message: "当前阶段不能准备" });
    }

    player.ready = ready;
    emitRoomState(roomId);
    return res.json({ success: true });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message || "设置准备状态失败" });
  }
});

app.post("/api/room/:roomId/start", (req, res) => {
  try {
    const roomId = String(req.params.roomId || "").trim();
    const playerId = String(req.body.playerId || "").trim();

    const room = ensureRoomExists(roomId);
    const player = ensurePlayerExists(room, playerId);

    if (player.id !== room.hostId) {
      return res.status(403).json({ success: false, message: "只有房主可以开始游戏" });
    }

    if (room.players.length < 2) {
      return res.status(400).json({ success: false, message: "至少需要 2 名玩家" });
    }

    const allReady = room.players.every((item) => item.ready);
    if (!allReady) {
      return res.status(400).json({ success: false, message: "还有玩家未准备" });
    }

    startQuestionVoting(room);
    return res.json({ success: true });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message || "开始游戏失败" });
  }
});

app.post("/api/admin/login", (req, res) => {
  try {
    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "").trim();
    const adminConfig = loadAdminConfig();

    if (username !== adminConfig.username || password !== adminConfig.password) {
      return res.status(401).json({ success: false, message: "账号或密码错误" });
    }

    const token = generateId("admin_");
    adminSessions[token] = {
      username,
      loginAt: Date.now()
    };

    return res.json({
      success: true,
      data: {
        token
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "管理员登录失败" });
  }
});

app.get("/api/admin/questions", requireAdminSession, (req, res) => {
  const questions = loadQuestions();
  return res.json({ success: true, data: questions });
});

app.post("/api/admin/questions", requireAdminSession, (req, res) => {
  try {
    const content = String(req.body.content || "").trim();
    if (!content) {
      return res.status(400).json({ success: false, message: "题目内容不能为空" });
    }

    const questions = loadQuestions();
    questions.push({
      id: generateId("q_"),
      content,
      enabled: true
    });
    saveQuestions(questions);

    return res.json({ success: true, data: questions });
  } catch (error) {
    return res.status(500).json({ success: false, message: "新增题目失败" });
  }
});

app.put("/api/admin/questions/:id", requireAdminSession, (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    const content = String(req.body.content || "").trim();
    const enabled = !!req.body.enabled;

    const questions = loadQuestions();
    const target = questions.find((item) => item.id === id);
    if (!target) {
      return res.status(404).json({ success: false, message: "题目不存在" });
    }

    if (!content) {
      return res.status(400).json({ success: false, message: "题目内容不能为空" });
    }

    target.content = content;
    target.enabled = enabled;
    saveQuestions(questions);

    return res.json({ success: true, data: questions });
  } catch (error) {
    return res.status(500).json({ success: false, message: "修改题目失败" });
  }
});

app.delete("/api/admin/questions/:id", requireAdminSession, (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    let questions = loadQuestions();
    questions = questions.filter((item) => item.id !== id);
    saveQuestions(questions);
    return res.json({ success: true, data: questions });
  } catch (error) {
    return res.status(500).json({ success: false, message: "删除题目失败" });
  }
});

io.on("connection", (socket) => {
  const roomId = String(socket.handshake.query.roomId || "").trim();
  const playerId = String(socket.handshake.query.playerId || "").trim();

  if (!roomId || !playerId) {
    return;
  }

  const room = getRoom(roomId);
  const player = getPlayer(room, playerId);
  if (!room || !player) {
    return;
  }

  player.socketId = socket.id;
  player.online = true;
  socket.join(roomId);

  emitRoomState(roomId);

  socket.on("chat_message", (payload) => {
    try {
      const text = String(payload?.text || "").trim();
      if (!text) {
        return;
      }
      const currentRoom = ensureRoomExists(roomId);
      const currentPlayer = ensurePlayerExists(currentRoom, playerId);

      const message = {
        id: generateId("m_"),
        sender: currentPlayer.nickname,
        senderPlayerId: currentPlayer.id,
        text,
        time: Date.now()
      };

      currentRoom.chatMessages.push(message);
      if (currentRoom.chatMessages.length > 100) {
        currentRoom.chatMessages = currentRoom.chatMessages.slice(-100);
      }

      io.to(roomId).emit("chat_message", message);
      emitRoomState(roomId);
    } catch (error) {
      socket.emit("error_message", { message: error.message || "发送聊天失败" });
    }
  });

  socket.on("vote_question", (payload) => {
    try {
      const questionId = String(payload?.questionId || "").trim();
      if (!questionId) {
        throw new Error("题目不能为空");
      }

      const currentRoom = ensureRoomExists(roomId);
      ensurePlayerExists(currentRoom, playerId);

      if (currentRoom.status !== "question_voting") {
        throw new Error("当前不是题目投票阶段");
      }

      const voting = currentRoom.round.questionVoting;
      const target = voting.options.find((item) => item.id === questionId);
      if (!target) {
        throw new Error("题目不存在");
      }

      const oldQuestionId = voting.playerVotes[playerId];
      if (oldQuestionId === questionId) {
        emitRoomState(roomId);
        return;
      }

      if (oldQuestionId && voting.votes[oldQuestionId] > 0) {
        voting.votes[oldQuestionId] -= 1;
      }

      voting.playerVotes[playerId] = questionId;
      voting.votes[questionId] = (voting.votes[questionId] || 0) + 1;

      emitRoomState(roomId);
    } catch (error) {
      socket.emit("error_message", { message: error.message || "题目投票失败" });
    }
  });

  socket.on("submit_description", (payload) => {
    try {
      const text = String(payload?.text || "").trim();
      if (!text) {
        throw new Error("描述不能为空");
      }

      const currentRoom = ensureRoomExists(roomId);
      ensurePlayerExists(currentRoom, playerId);

      if (currentRoom.status !== "describing") {
        throw new Error("当前不是描述提交阶段");
      }

      if (currentRoom.round.descriptions[playerId]) {
        throw new Error("你已经提交过描述");
      }

      currentRoom.round.descriptions[playerId] = text;

      if (checkAllDescriptionsSubmitted(currentRoom)) {
        moveToSorting(currentRoom);
      } else {
        emitRoomState(roomId);
      }
    } catch (error) {
      socket.emit("error_message", { message: error.message || "提交描述失败" });
    }
  });

  socket.on("request_control", () => {
    try {
      const currentRoom = ensureRoomExists(roomId);
      const currentPlayer = ensurePlayerExists(currentRoom, playerId);

      if (currentRoom.status !== "sorting") {
        throw new Error("当前不是排序阶段");
      }
      if (currentRoom.round.controllerPlayerId === currentPlayer.id) {
        throw new Error("你已经是当前控制人");
      }
      if (currentRoom.round.controlRequest && currentRoom.round.controlRequest.status === "pending") {
        throw new Error("当前已有其他玩家申请控制权，请等待处理");
      }

      currentRoom.round.controlRequest = {
        applicantPlayerId: currentPlayer.id,
        status: "pending",
        createdAt: Date.now()
      };

      emitRoomState(roomId);
    } catch (error) {
      socket.emit("error_message", { message: error.message || "申请控制权失败" });
    }
  });

  socket.on("respond_control_request", (payload) => {
    try {
      const approve = !!payload?.approve;
      const currentRoom = ensureRoomExists(roomId);
      const currentPlayer = ensurePlayerExists(currentRoom, playerId);

      if (currentRoom.status !== "sorting") {
        throw new Error("当前不是排序阶段");
      }
      if (currentRoom.round.controllerPlayerId !== currentPlayer.id) {
        throw new Error("只有当前控制人可以处理申请");
      }
      if (!currentRoom.round.controlRequest || currentRoom.round.controlRequest.status !== "pending") {
        throw new Error("当前没有待处理的申请");
      }

      const applicantId = currentRoom.round.controlRequest.applicantPlayerId;
      const applicant = getPlayer(currentRoom, applicantId);
      if (!applicant) {
        currentRoom.round.controlRequest = null;
        emitRoomState(roomId);
        throw new Error("申请玩家不存在");
      }

      if (approve) {
        currentRoom.round.controllerPlayerId = applicantId;
      }

      currentRoom.round.controlRequest = null;
      emitRoomState(roomId);
    } catch (error) {
      socket.emit("error_message", { message: error.message || "处理控制权申请失败" });
    }
  });

  socket.on("reorder_cards", (payload) => {
    try {
      const orderedPlayerIds = Array.isArray(payload?.orderedPlayerIds) ? payload.orderedPlayerIds : [];
      const currentRoom = ensureRoomExists(roomId);
      ensurePlayerExists(currentRoom, playerId);

      if (currentRoom.status !== "sorting") {
        throw new Error("当前不是排序阶段");
      }
      if (currentRoom.round.controllerPlayerId !== playerId) {
        throw new Error("只有当前控制人可以拖拽排序");
      }

      const roomPlayerIds = currentRoom.players.map((item) => item.id).sort();
      const sortedInputIds = [...orderedPlayerIds].sort();

      if (roomPlayerIds.length !== sortedInputIds.length) {
        throw new Error("排序数据数量不正确");
      }

      for (let i = 0; i < roomPlayerIds.length; i += 1) {
        if (roomPlayerIds[i] !== sortedInputIds[i]) {
          throw new Error("排序数据无效");
        }
      }

      currentRoom.round.orderedPlayerIds = orderedPlayerIds;
      emitRoomState(roomId);
    } catch (error) {
      socket.emit("error_message", { message: error.message || "更新排序失败" });
    }
  });

  socket.on("submit_settlement", () => {
    try {
      const currentRoom = ensureRoomExists(roomId);
      ensurePlayerExists(currentRoom, playerId);

      if (currentRoom.status !== "sorting") {
        throw new Error("当前不是排序阶段");
      }
      if (currentRoom.round.controllerPlayerId !== playerId) {
        throw new Error("只有当前控制人可以提交并结算");
      }

      settleRound(currentRoom);
    } catch (error) {
      socket.emit("error_message", { message: error.message || "提交结算失败" });
    }
  });

  socket.on("continue_next_round", () => {
    try {
      const currentRoom = ensureRoomExists(roomId);
      ensurePlayerExists(currentRoom, playerId);

      if (currentRoom.status !== "result") {
        throw new Error("当前不是继续阶段");
      }

      currentRoom.round.continueVotes[playerId] = true;

      if (checkAllOnlinePlayersContinued(currentRoom)) {
        startQuestionVoting(currentRoom);
      } else {
        emitRoomState(roomId);
      }
    } catch (error) {
      socket.emit("error_message", { message: error.message || "继续下一轮失败" });
    }
  });

  socket.on("disconnect", () => {
    try {
      const currentRoom = getRoom(roomId);
      const currentPlayer = getPlayer(currentRoom, playerId);
      if (!currentRoom || !currentPlayer) {
        return;
      }

      currentPlayer.online = false;
      currentPlayer.socketId = "";

      if (currentRoom.round.controllerPlayerId === currentPlayer.id && currentRoom.status === "sorting") {
        currentRoom.round.controllerPlayerId = chooseRandomController(currentRoom);
        currentRoom.round.controlRequest = null;
      }

      reassignHostIfNeeded(currentRoom);

      if (currentRoom.status === "result" && checkAllOnlinePlayersContinued(currentRoom)) {
        startQuestionVoting(currentRoom);
      } else {
        emitRoomState(roomId);
      }

      setTimeout(() => {
        cleanupRoomIfEmpty(roomId);
      }, 30000);
    } catch (error) {
      console.error("断开连接处理失败", error);
    }
  });
});

server.listen(PORT, () => {
  console.log(`服务已启动：http://localhost:${PORT}`);
});