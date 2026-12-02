const { verifyAccessToken } = require('../utils/jwt');
const { errorResponse } = require('../utils/response');
const { prisma } = require('../config/database');
const { memoryCache } = require('../utils/cache');

const USER_CACHE_TTL_SECONDS = 60;
const userCacheKey = (userId) => `auth_user:${userId}`;

/**
 * Drop the cached auth record for a user (call after status/role/shop/profile changes or logout).
 */
function invalidateUserAuthCache(userId) {
  if (userId) memoryCache.del(userCacheKey(userId));
}

async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization;

    // 1. Read & verify Authorization header exists
    if (!authHeader) {
      return errorResponse(res, 'Authentication required', 401);
    }

    // 2. Verify format starts with "Bearer " and has token part
    if (!authHeader.startsWith('Bearer ')) {
      return errorResponse(res, 'Invalid authorization header', 401);
    }

    const token = authHeader.split(' ')[1];
    if (!token || token.trim() === '') {
      return errorResponse(res, 'Invalid authorization header', 401);
    }

    // 3. Verify JWT using secret
    const decoded = verifyAccessToken(token);
    if (!decoded || !decoded.userId) {
      return errorResponse(res, 'Invalid or expired access token', 401);
    }

    // 4. Find user (cached for 60s per user to avoid a DB round-trip on every request)
    let user = memoryCache.get(userCacheKey(decoded.userId));
    if (!user) {
      user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: {
          id: true,
          shopId: true,
          role: true,
          fullName: true,
          email: true,
          mobile: true,
          status: true,
        },
      });
      if (user) memoryCache.set(userCacheKey(decoded.userId), user, USER_CACHE_TTL_SECONDS);
    }

    // 5. Verify user still exists in database
    if (!user) {
      return errorResponse(res, 'User not found', 401);
    }

    // 6. Verify user status is ACTIVE
    if (user.status !== 'ACTIVE') {
      return errorResponse(res, 'User account is inactive', 403);
    }

    // 7. Attach authenticated user payload to req.user
    req.user = {
      id: user.id,
      shopId: user.shopId,
      role: user.role,
      fullName: user.fullName,
      email: user.email,
      mobile: user.mobile,
      status: user.status,
    };

    next();
  } catch (error) {
    return errorResponse(res, 'Invalid or expired access token', 401);
  }
}

module.exports = {
  authenticate,
  authMiddleware: authenticate,
  invalidateUserAuthCache,
};
