const { verifyAccessToken } = require('../utils/jwt');
const env = require('./env');

let io = null;

/**
 * Extract the bearer token a client sent during the Socket.IO handshake.
 * Accepted (in order): handshake.auth.token, handshake.query.token, Authorization header.
 */
function extractHandshakeToken(handshake = {}) {
  let token = (handshake.auth && handshake.auth.token) || (handshake.query && handshake.query.token);
  if (!token && handshake.headers && typeof handshake.headers.authorization === 'string') {
    token = handshake.headers.authorization;
  }
  if (typeof token !== 'string') return null;
  token = token.trim();
  if (token.toLowerCase().startsWith('bearer ')) token = token.slice(7).trim();
  return token || null;
}

/**
 * Socket.IO middleware: reject connections without a valid access token.
 */
function socketAuthMiddleware(socket, next) {
  const token = extractHandshakeToken(socket.handshake);
  const decoded = token ? verifyAccessToken(token) : null;
  if (!decoded || !decoded.userId) {
    return next(new Error('Unauthorized'));
  }
  socket.data.user = { id: decoded.userId, shopId: decoded.shopId || null, role: decoded.role };
  return next();
}

function initSocket(server) {
  const { Server } = require('socket.io');
  io = new Server(server, {
    cors: {
      origin: env.CORS_ORIGIN || '*',
      methods: ['GET', 'POST'],
    },
  });

  io.use(socketAuthMiddleware);

  io.on('connection', (socket) => {
    const user = socket.data.user || {};

    // Automatically join the authenticated user's own shop room
    if (user.shopId) {
      socket.join(`shop_${user.shopId}`);
    }

    // Kept for backward compatibility: clients may still emit join_shop, but they can only join their own shop
    socket.on('join_shop', (shopId) => {
      if (!shopId || !user.shopId) return;
      if (String(shopId) !== String(user.shopId)) {
        socket.emit('join_shop_error', { message: 'Forbidden: cannot join another shop' });
        return;
      }
      socket.join(`shop_${user.shopId}`);
    });
  });

  return io;
}

function getIO() {
  return io;
}

function emitShopEvent(shopId, eventName, payload) {
  if (io && shopId) {
    const room = `shop_${shopId}`;
    io.to(room).emit(eventName, payload);
  }
}

module.exports = {
  initSocket,
  getIO,
  emitShopEvent,
  // exported for tests
  socketAuthMiddleware,
  extractHandshakeToken,
};
