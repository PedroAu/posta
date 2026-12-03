#!/usr/bin/env python3
"""Fixed local AWS-protocol responses for a network-none diagnostics fixture.

This server never contacts AWS, records no headers/credentials and implements
only five read operations. The staged diagnostics factory must explicitly use
its local endpoints; production source is never changed by this helper.
"""
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote
from xml.sax.saxutils import escape

CONFIG = Path('/etc/posta/intake/posta-provider-diagnostics-config.json')
STATUS = Path('/run/posta-provider-diagnostics-http-status.json')


def main():
    if (os.geteuid() != 0 or not Path('/.dockerenv').is_file()
            or os.environ.get('POSTA_PROVIDER_HTTP_FIXTURE') != '1'):
        raise RuntimeError('provider HTTP fixture unavailable')
    config = json.loads(CONFIG.read_text())
    calls = []
    def record(operation):
        calls.append(operation)
        STATUS.write_text(json.dumps({'operations': calls, 'awsUsed': False, 'sendCalls': 0}, sort_keys=True)+'\n')
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def response(self, value, content_type='application/json'):
            raw = json.dumps(value).encode() if content_type == 'application/json' else value.encode()
            self.send_response(200)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def allowed(self):
            # Validate signing occurred using only the known synthetic identity.
            return (self.headers.get('Authorization', '').startswith('AWS4-HMAC-SHA256 Credential=ASIA'+'A'*16+'/')
                    and self.headers.get('X-Amz-Security-Token') == 'syntheticOnly')

        def do_GET(self):
            if not self.allowed():
                self.send_error(403); return
            path = unquote(self.path)
            if path == '/ses/v2/email/account':
                record('GetAccount')
                self.response({'SendingEnabled': True, 'ProductionAccessEnabled': True,
                    'SendQuota': {'Max24HourSend': 1000, 'SentLast24Hours': 10, 'MaxSendRate': 10}})
            elif path == '/ses/v2/email/identities/'+config['identity']:
                record('GetEmailIdentity')
                self.response({'VerifiedForSendingStatus': True,
                    'DkimAttributes': {'Status': 'SUCCESS', 'SigningEnabled': True}})
            elif path == '/ses/v2/email/configuration-sets/'+config['configurationSet']+'/event-destinations':
                record('GetConfigurationSetEventDestinations')
                self.response({'EventDestinations': [{'Enabled': True,
                    'SnsDestination': {'TopicArn': config['topicArn']},
                    'MatchingEventTypes': ['DELIVERY', 'BOUNCE', 'COMPLAINT']}]})
            else:
                self.send_error(404)

        def do_POST(self):
            if not self.allowed():
                self.send_error(403); return
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 8192: raise ValueError()
                payload = parse_qs(self.rfile.read(length).decode('ascii'), strict_parsing=True)
            except (ValueError, UnicodeError):
                self.send_error(400); return
            action = payload.get('Action')
            if self.path in ('/sts', '/sts/') and payload == {'Action': ['GetCallerIdentity'], 'Version': ['2011-06-15']}:
                record('GetCallerIdentity')
                role = config['roleArn'].split('/')[-1]
                self.response('<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">'
                    '<GetCallerIdentityResult><Account>'+config['accountId']+'</Account><Arn>arn:aws:sts::'+config['accountId']+
                    ':assumed-role/'+role+'/fixture-session</Arn><UserId>fixture</UserId></GetCallerIdentityResult>'
                    '<ResponseMetadata><RequestId>fixture</RequestId></ResponseMetadata></GetCallerIdentityResponse>', 'text/xml')
            elif self.path in ('/sns', '/sns/') and action == ['GetSubscriptionAttributes'] and payload == {
                    'Action': action, 'Version': ['2010-03-31'], 'SubscriptionArn': [config['subscriptionArn']]}:
                record('GetSubscriptionAttributes')
                attributes = {'PendingConfirmation': 'false', 'TopicArn': config['topicArn'], 'Protocol': 'https',
                    'Endpoint': config['appUrl']+'/webhooks/ses', 'RawMessageDelivery': 'false'}
                entries = ''.join('<entry><key>'+escape(k)+'</key><value>'+escape(v)+'</value></entry>' for k,v in attributes.items())
                self.response('<GetSubscriptionAttributesResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/">'
                    '<GetSubscriptionAttributesResult><Attributes>'+entries+'</Attributes></GetSubscriptionAttributesResult>'
                    '<ResponseMetadata><RequestId>fixture</RequestId></ResponseMetadata></GetSubscriptionAttributesResponse>', 'text/xml')
            else:
                self.send_error(404)
    STATUS.write_text(json.dumps({'operations': [], 'awsUsed': False, 'sendCalls': 0})+'\n')
    server = HTTPServer(('127.0.0.1', 4312), Handler)
    print('POSTA_PROVIDER_HTTP_FIXTURE_READY', flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
