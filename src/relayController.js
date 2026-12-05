const Queue = require('bull')
const { numberToHex, toWei, toHex, toBN, toChecksumAddress } = require('web3-utils')
const content = require('../abis/mixerABI.json')
const {
  isValidProof, isValidArgs, isKnownContract, isEnoughFee
} = require('./utils')
const config = require('../config')
const { redisClient, redisOpts } = require('./redis')
const { web3, fetcher } = require('./instances')
const logger = require('./logger')

const withdrawQueue = new Queue('withdraw', redisOpts)
const responseCallbacks = {}

const respond = (job, { msg, status }) => {
  const response = responseCallbacks[job.id]
  if (!response) {
    logger.warn('Response callback not found', { jobId: job.id })
    return
  }
  response.status(status).json(msg)
  delete responseCallbacks[job.id]
}

withdrawQueue.on('completed', respond)

async function relayController(req, resp) {
  const { proof, args, contract } = req.body
  let { valid, reason } = isValidProof(proof)

  if (!valid) {
    logger.warn('Proof is invalid', { reason })
    return resp.status(400).json({ error: 'Proof format is invalid' })
  }

  ({ valid, reason } = isValidArgs(args))
  if (!valid) {
    logger.warn('Arguments are invalid', { reason })
    return resp.status(400).json({ error: 'Withdraw arguments are invalid' })
  }

  let currency
  let amount
  ;({ valid, currency, amount } = isKnownContract(contract))
  if (!valid) {
    logger.warn('Contract is unsupported', { contract })
    return resp.status(400).json({ error: 'This relayer does not support the token' })
  }

  const [root, nullifierHash, recipient, relayer, fee, refund] = [
    args[0],
    args[1],
    toChecksumAddress(args[2]),
    toChecksumAddress(args[3]),
    toBN(args[4]),
    toBN(args[5])
  ]

  logger.info('Relay request validated', {
    contract,
    currency,
    amount,
    recipient,
    fee: fee.toString(),
    refund: refund.toString()
  })

  if (currency === 'eth' && !refund.isZero()) {
    return resp.status(400).json({ error: 'Cannot send refund for eth currency.' })
  }

  if (relayer !== web3.eth.defaultAccount) {
    logger.warn('Proof targets a different relayer', { relayer })
    return resp.status(400).json({ error: 'Relayer address is invalid' })
  }

  const requestJob = await withdrawQueue.add({
    contract,
    nullifierHash,
    root,
    proof,
    args,
    currency,
    amount,
    fee: fee.toString(),
    refund: refund.toString()
  }, { removeOnComplete: true })

  responseCallbacks[requestJob.id] = resp
}

withdrawQueue.process(async function (job, done) {
  logger.info('Withdrawal started', { jobId: job.id })
  const gasPrices = fetcher.gasPrices
  const { contract, nullifierHash, root, proof, args, refund, currency, amount, fee } = job.data

  try {
    const mixer = new web3.eth.Contract(content, contract)
    const isSpent = await mixer.methods.isSpent(nullifierHash).call()
    if (isSpent) {
      done(null, { status: 400, msg: { error: 'The note has been spent.' } })
      return
    }

    const isKnownRoot = await mixer.methods.isKnownRoot(root).call()
    if (!isKnownRoot) {
      done(null, { status: 400, msg: { error: 'The merkle root is too old or invalid.' } })
      return
    }

    let gas = await mixer.methods.withdraw(proof, ...args).estimateGas({
      from: web3.eth.defaultAccount,
      value: refund
    })
    gas += 50000

    const { isEnough, reason } = isEnoughFee({
      gas,
      gasPrices,
      currency,
      amount,
      refund: toBN(refund),
      ethPrices: fetcher.ethPrices,
      fee: toBN(fee)
    })

    if (!isEnough) {
      logger.warn('Relay fee is insufficient', { reason, jobId: job.id })
      done(null, { status: 400, msg: { error: reason } })
      return
    }

    const data = mixer.methods.withdraw(proof, ...args).encodeABI()
    let nonce = Number(await redisClient.get('nonce'))
    const tx = {
      from: web3.eth.defaultAccount,
      value: numberToHex(refund),
      gas: numberToHex(gas),
      gasPrice: toHex(toWei(gasPrices.fast.toString(), 'gwei')),
      to: mixer.options.address,
      netId: config.netId,
      data,
      nonce
    }

    nonce += 1
    await redisClient.set('nonce', nonce)
    await sendTx(tx, done)
  } catch (error) {
    logger.error('Withdrawal processing failed', { error: error.message, jobId: job.id })
    done(null, {
      status: 400,
      msg: { error: 'Internal Relayer Error. Please use a different relayer service' }
    })
  }
})

async function sendTx(tx, done, retryAttempt = 1) {
  const signedTx = await web3.eth.accounts.signTransaction(tx, config.privateKey)
  const result = web3.eth.sendSignedTransaction(signedTx.rawTransaction)

  result.once('transactionHash', function (txHash) {
    done(null, { status: 200, msg: { txHash } })
    logger.info('Transaction sent', { txHash })
  }).on('error', async function (error) {
    const retryable = error.message === 'Returned error: Transaction gas price supplied is too low. There is another transaction with same nonce in the queue. Try increasing the gas price or incrementing the nonce.' ||
      error.message === 'Returned error: Transaction nonce is too low. Try incrementing the nonce.'

    if (retryable && retryAttempt <= 10) {
      const newNonce = tx.nonce + 1
      tx.nonce = newNonce
      await redisClient.set('nonce', newNonce)
      logger.warn('Retrying transaction with a new nonce', { retryAttempt, newNonce })
      await sendTx(tx, done, retryAttempt + 1)
      return
    }

    logger.error('Transaction failed', { error: error.message })
    done(null, {
      status: 400,
      msg: { error: 'Internal Relayer Error. Please use a different relayer service' }
    })
  })
}

module.exports = relayController
