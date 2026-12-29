import mongoose from 'mongoose';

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
    console.log(`[MongoDB] Connected successfully: ${conn.connection.host}`);
    return conn;
  } catch (error) {
    console.error(`[MongoDB] Connection error: ${error.message}`);
    throw error;
  }
};

export const disconnectDB = async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
};
