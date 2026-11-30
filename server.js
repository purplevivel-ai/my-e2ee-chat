const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.static(__dirname));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const GRACE_PERIOD_MS = 3 * 60 * 1000; // 3 минуты
const rooms = new Map();

function destroyRoom(roomId, reasonForPeers = 'Чат уничтожен.') {
  const room = rooms.get(roomId);
  if (!room) return;

  if (room.roomTimer) {
    clearTimeout(room.roomTimer);
    room.roomTimer = null;
  }
  for (const timer of room.graceTimers.values()) {
    clearTimeout(timer);
  }
  room.graceTimers.clear();

  io.to(roomId).emit('room_destroyed', reasonForPeers);
  rooms.delete(roomId);
  io.in(roomId).socketsLeave(roomId);
}

function scheduleRoomExpiry(roomId, durationMs = GRACE_PERIOD_MS) {
  const room = rooms.get(roomId);
  if (!room) return;

  if (room.roomTimer) {
    clearTimeout(room.roomTimer);
  }

  const expiresAt = Date.now() + durationMs;
  room.expiresAt = expiresAt;
  io.to(roomId).emit('timer_sync', { expiresAt });

  room.roomTimer = setTimeout(() => {
    destroyRoom(roomId, 'Время активного таймера (3 мин) истекло. Чат уничтожен.');
  }, durationMs);
}

io.on('connection', (socket) => {
  socket.on('create_room', ({ sessionToken }) => {
    if (!sessionToken) return;
    const roomId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');

    rooms.set(roomId, {
      users: new Map(),       // socket.id -> sessionToken
      graceTimers: new Map(), // sessionToken -> timer ID
      roomTimer: null,
      expiresAt: null,
      status: 'WAITING'
    });

    socket.join(roomId);
    socket.roomId = roomId;
    socket.sessionToken = sessionToken;
    rooms.get(roomId).users.set(socket.id, sessionToken);

    socket.emit('room_created', { roomId });
    scheduleRoomExpiry(roomId, GRACE_PERIOD_MS);
  });

  socket.on('join_room', ({ roomId, sessionToken }) => {
    const room = rooms.get(roomId);

    if (!room) {
      return socket.emit('error_message', 'Чат не найден или уже уничтожен.');
    }

    if (room.graceTimers.has(sessionToken)) {
      clearTimeout(room.graceTimers.get(sessionToken));
      room.graceTimers.delete(sessionToken);
    }

    const activeTokens = new Set(room.users.values());

    if (activeTokens.size >= 2 && !activeTokens.has(sessionToken)) {
      io.to(roomId).emit('security_breach', 'Обнаружена попытка стороннего подключения! Чат уничтожается.');
      destroyRoom(roomId, 'Чат уничтожен из-за попытки стороннего подключения.');
      return socket.emit('error_message', 'Доступ запрещен. Комната заблокирована.');
    }

    const isReturning = activeTokens.has(sessionToken);

    socket.join(roomId);
    socket.roomId = roomId;
    socket.sessionToken = sessionToken;
    room.users.set(socket.id, sessionToken);

    const uniqueUsers = new Set(room.users.values()).size;
    if (uniqueUsers === 2) {
      room.status = 'LOCKED';
      io.to(roomId).emit('chat_ready', {
        message: isReturning ? 'Собеседник вернулся в чат.' : 'Собеседник подключился. Чат защищен.'
      });
    } else {
      socket.emit('joined_waiting');
    }

    // Обновляем активный 3-минутный таймер при входе/возврате
    scheduleRoomExpiry(roomId, GRACE_PERIOD_MS);
  });

  socket.on('send_encrypted_message', (encryptedData) => {
    if (!socket.roomId || !rooms.has(socket.roomId)) return;
    socket.to(socket.roomId).emit('receive_encrypted_message', encryptedData);
    // Сбрасываем/обновляем активный 3-минутный таймер при активности в чате
    scheduleRoomExpiry(socket.roomId, GRACE_PERIOD_MS);
  });

  socket.on('destroy_room_manual', () => {
    const roomId = socket.roomId;
    if (!roomId) return;
    destroyRoom(roomId, 'Чат уничтожен собеседником.');
  });

  socket.on('disconnect', () => {
    const roomId = socket.roomId;
    if (!roomId || !rooms.has(roomId)) return;

    const room = rooms.get(roomId);
    const token = socket.sessionToken || room.users.get(socket.id);
    room.users.delete(socket.id);

    // Если все временно отключились (например, свернули браузер на телефоне),
    // всё равно держим комнату до истечения активного таймера в 3 минуты
    if (token) {
      io.to(roomId).emit('peer_paused', {
        message: 'Связь временно прервана. Комната активна до истечения таймера (3 мин).'
      });

      if (room.graceTimers.has(token)) {
        clearTimeout(room.graceTimers.get(token));
      }

      const graceTimer = setTimeout(() => {
        const currentRoom = rooms.get(roomId);
        if (!currentRoom) return;
        const stillConnected = Array.from(currentRoom.users.values()).includes(token);
        if (!stillConnected) {
          destroyRoom(roomId, 'Время ожидания переподключения (3 мин) истекло.');
        }
      }, GRACE_PERIOD_MS);

      room.graceTimers.set(token, graceTimer);
    }

    // Если таймер комнаты ещё не запущен, запускаем на 3 минуты
    if (!room.expiresAt || room.expiresAt <= Date.now()) {
      scheduleRoomExpiry(roomId, GRACE_PERIOD_MS);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
