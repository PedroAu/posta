"""Ephemeral synthetic SNS HTTPS failure target. No production data or logs."""
import json
import os


def handler(event, _context):
    # Public endpoint: do not log request bodies, tokens or headers. This code
    # accepts only the test topic; SNS confirmation also permits unauthenticated
    # calls, so IAM alone is not a reliable containment boundary for that API.
    try:
        if event.get('isBase64Encoded') or event.get('requestContext', {}).get('http', {}).get('method') != 'POST':
            return {'statusCode': 400, 'body': ''}
        body = event.get('body')
        if not isinstance(body, str) or len(body.encode('utf8')) > 16384:
            return {'statusCode': 400, 'body': ''}
        message = json.loads(body)
        topic = os.environ['DRILL_TOPIC_ARN']
        headers = {str(key).lower(): value for key, value in event.get('headers', {}).items()}
        if not isinstance(message, dict) or message.get('TopicArn') != topic or headers.get('x-amz-sns-topic-arn') != topic:
            return {'statusCode': 400, 'body': ''}
        if message.get('Type') == 'SubscriptionConfirmation' and headers.get('x-amz-sns-message-type') == 'SubscriptionConfirmation':
            token = message.get('Token')
            if not isinstance(token, str) or not 1 <= len(token) <= 2048:
                return {'statusCode': 400, 'body': ''}
            import boto3
            boto3.client('sns').confirm_subscription(TopicArn=topic, Token=token)
            return {'statusCode': 200, 'body': ''}
        if message.get('Type') == 'Notification' and headers.get('x-amz-sns-message-type') == 'Notification':
            return {'statusCode': 503, 'body': ''}
    except Exception:
        return {'statusCode': 503, 'body': ''}
    return {'statusCode': 400, 'body': ''}
