import mongoose from 'mongoose';
import { sanitizeErrorMeta } from '../middleware/requestLogger.js';

const READY_STATE_LABELS = Object.freeze({
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting'
});

export const getDatabaseStatus = () =>
  READY_STATE_LABELS[mongoose.connection.readyState] || 'unknown';

export const isDatabaseReady = () => mongoose.connection.readyState === 1;

export const connectDB = async (
  uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/vapormic',
  options = {}
) => {
  try {
    const conn = await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 5000,
      autoIndex: false,
      ...options
    });
    console.log(
      JSON.stringify({
        level: 'info',
        event: 'db_connected',
        status: 'connected'
      })
    );
    return conn;
  } catch (error) {
    const meta = sanitizeErrorMeta(error);
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'db_connect_error',
        errorName: meta.name,
        errorCode: meta.code
      })
    );
    throw error;
  }
};

export const disconnectDB = async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
};
