// node-config with no config file for these properties.
const config = require('config');
console.log(JSON.stringify({ uri: config.get('mongoURI'), port: config.get('server.port') }));
