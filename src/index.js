const express = require('express')
const { netId, port, relayerServiceFee } = require('../config')
const relayController = require('./relayController')
const { fetcher, web3 } = require('./instances')
const { getMixers } = require('./utils')
const mixers = getMixers()
const { redisClient } = require('./redis')
const logger = require('./logger')
const app = express()
app.use(express.json())

app.use((err, req, res, next) => {
  if (err) {
    logger.warn('Invalid request data', { error: err.message })
    res.send('Invalid Request data')
  } else {
    next()
  }
})

app.use(function(req, res, next) {
  res.header('Access-Control-Allow-Origin', '*')
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept')
  next()
})

app.get('/', function (req, res) {
  res.send('This is <a href=https://<scrubbed-url-domain>>tornado.cash</a> Relayer service. Check the <a href=/status>/status</a> for settings')
})

app.get('/status', async function (req, res) {
  let nonce = await redisClient.get('nonce')
  const { ethPrices, gasPrices } = fetcher
  res.json({ relayerAddress: web3.eth.defaultAccount, mixers, gasPrices, netId, ethPrices, relayerServiceFee, nonce })
})

app.post('/relay', relayController)

let server = app.listen(port || 8000)
server.setTimeout(600000)
logger.info('Gas price oracle started')
fetcher.fetchGasPrice()
fetcher.fetchPrices()
fetcher.fetchNonce()

logger.info('Relayer started', {
  port: port || 8000,
  relayerAddress: web3.eth.defaultAccount,
  mixers,
  gasPrices: fetcher.gasPrices,
  netId,
  ethPrices: fetcher.ethPrices,
  relayerServiceFee
})