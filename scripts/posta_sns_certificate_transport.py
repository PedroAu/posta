#!/usr/bin/python3
"""Fetch one SNS signing certificate over authenticated HTTPS.

The service wrapper owns the session and fixed region. This module accepts no
CA, proxy, DNS override or endpoint option from a request.
"""
import http.client
import re
import signal
import ssl
import threading
import time


MAX_CERTIFICATE_BYTES = 20000
TIMEOUT_SECONDS = 5
REGION = re.compile(r'^[a-z]{2}(?:-[a-z]+)+-[1-9]$')
PATH = re.compile(r'^/SimpleNotificationService-[A-Za-z0-9_-]+\.pem$')


def _unavailable():
    return RuntimeError('SNS certificate transport unavailable')


def _timeout(_signum, _frame):
    raise TimeoutError('SNS certificate transport timed out')


def fetch_sns_certificate(region, url):
    if not isinstance(region, str) or REGION.fullmatch(region) is None or not isinstance(url, str):
        raise _unavailable()
    prefix = f'https://sns.{region}.amazonaws.com'
    if not url.startswith(prefix) or PATH.fullmatch(url[len(prefix):]) is None:
        raise _unavailable()
    if threading.current_thread() is not threading.main_thread() or signal.getitimer(signal.ITIMER_REAL) != (0.0, 0.0):
        raise _unavailable()
    previous = signal.signal(signal.SIGALRM, _timeout)
    connection = None
    try:
        start = time.monotonic()
        signal.setitimer(signal.ITIMER_REAL, TIMEOUT_SECONDS)
        context = ssl.create_default_context()
        if not context.check_hostname or context.verify_mode != ssl.CERT_REQUIRED:
            raise _unavailable()
        connection = http.client.HTTPSConnection(f'sns.{region}.amazonaws.com', 443,
                                                 timeout=TIMEOUT_SECONDS, context=context)
        connection.request('GET', url[len(prefix):], headers={'Accept-Encoding': 'identity', 'Connection': 'close'})
        response = connection.getresponse()
        if response.status != 200:
            raise _unavailable()
        encoding = response.headers.get_all('Content-Encoding', [])
        lengths = response.headers.get_all('Content-Length', [])
        if (len(encoding) > 1 or (encoding and encoding[0].lower().strip() != 'identity')
                or len(lengths) > 1 or (lengths and (not lengths[0].isdigit()
                    or int(lengths[0]) > MAX_CERTIFICATE_BYTES))):
            raise _unavailable()
        remaining = TIMEOUT_SECONDS - (time.monotonic() - start)
        if remaining <= 0:
            raise _unavailable()
        if connection.sock is not None:
            connection.sock.settimeout(remaining)
        body = response.read(MAX_CERTIFICATE_BYTES + 1)
        if (not body or len(body) > MAX_CERTIFICATE_BYTES
                or (lengths and len(body) != int(lengths[0]))
                or time.monotonic() - start >= TIMEOUT_SECONDS):
            raise _unavailable()
        return body
    except (OSError, ValueError, http.client.HTTPException, ssl.SSLError, TimeoutError) as error:
        raise _unavailable() from error
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
        if connection is not None:
            connection.close()
