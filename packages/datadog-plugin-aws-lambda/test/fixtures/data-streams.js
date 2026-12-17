'use strict'

const headers = {
  'x-datadog-trace-id': '1234',
  'x-datadog-parent-id': '5678',
  'x-datadog-sampling-priority': '2',
}
const sources = {
  sqs: 'arn:aws:sqs:us-east-1:123456789012:input',
  sns: 'arn:aws:sns:us-east-1:123456789012:input',
  'sns-sqs': 'arn:aws:sqs:us-east-1:123456789012:input',
  'event-bridge-sqs': 'arn:aws:sqs:us-east-1:123456789012:input',
  kinesis: 'arn:aws:kinesis:us-east-1:123456789012:stream/input',
  'event-bridge': 'order.created',
}
const kinds = Object.keys(sources)

/**
 * @param {string} kind Messaging envelope.
 * @param {Record<string, string>|undefined} carrier Message carrier.
 * @param {string} [source] Source resource.
 */
function record (kind, carrier, source = sources[kind]) {
  const attribute = carrier === undefined ? undefined : { Type: 'String', Value: JSON.stringify(carrier) }
  if (kind === 'sns') {
    return {
      Sns: {
        TopicArn: source,
        Timestamp: '2023-11-14T22:13:20.000Z',
        MessageAttributes: { _datadog: attribute },
      },
    }
  }
  if (kind === 'kinesis') {
    return {
      eventSourceARN: source,
      eventID: 'shardId-000000000000:1',
      kinesis: {
        approximateArrivalTimestamp: 1700000000,
        data: Buffer.from(JSON.stringify({ message: '€ — 日本', _datadog: carrier })).toString('base64'),
      },
    }
  }
  const result = {
    eventSource: 'aws:sqs',
    eventSourceARN: source,
    attributes: { SentTimestamp: '1700000000000' },
    messageAttributes: {},
  }
  if (kind === 'sqs') {
    if (carrier !== undefined) result.messageAttributes._datadog = { stringValue: JSON.stringify(carrier) }
  } else {
    const body = kind === 'sns-sqs'
      ? {
          Type: 'Notification',
          TopicArn: sources.sns,
          Timestamp: '2023-11-14T22:13:20.000Z',
          MessageAttributes: { _datadog: attribute },
        }
      : {
          'detail-type': sources['event-bridge'],
          source: 'orders',
          time: '2023-11-14T22:13:20.000Z',
          detail: { _datadog: carrier },
        }
    result.body = JSON.stringify(body)
  }
  return result
}

/**
 * @param {string} kind Messaging envelope.
 * @param {(Record<string, string>|undefined)[]} [carriers] Per-message carriers.
 */
function event (kind, carriers = [headers]) {
  if (kind === 'event-bridge') {
    return {
      'detail-type': sources[kind],
      source: 'orders',
      time: '2023-11-14T22:13:20.000Z',
      detail: { _datadog: carriers[0] },
    }
  }
  return { Records: carriers.map(carrier => record(kind, carrier)) }
}

module.exports = { headers, sources, kinds, record, event }
