module.exports = {
  apps: [
    {
      name: 'wa-api',
      script: 'src/index.js',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 50,
      restart_delay: 5000,
      max_memory_restart: '250M',
      env: { NODE_ENV: 'production' }
    }
  ]
};
