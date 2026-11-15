"""Validate a specifically selected same-account IAM principal; no AWS calls here.

The caller supplies read-only IAM lookups. Identity matching does not prove the
principal has sts:AssumeRole permission; effective policies remain external.
"""
import re

ACCOUNT = '620444453976'
_ARN = re.compile(r'arn:aws:iam::620444453976:(user|role)/([A-Za-z0-9+=,.@_/-]{1,512})\Z')


def validate_principal(arn):
    match = _ARN.fullmatch(arn) if isinstance(arn, str) else None
    if not match or any(not part for part in match.group(2).split('/')) or len(match.group(2).split('/')[-1]) > 64:
        raise ValueError('assumer identity unavailable')
    return arn


def verify_identity(arn, identity, iam):
    validate_principal(arn)
    if not isinstance(identity, dict) or identity.get('Account') != ACCOUNT:
        raise ValueError('assumer identity unavailable')
    caller, principal_id = identity.get('Arn'), identity.get('UserId')
    if not isinstance(caller, str) or not isinstance(principal_id, str):
        raise ValueError('assumer identity unavailable')
    kind, path = _ARN.fullmatch(arn).groups()
    name = path.split('/')[-1]
    if kind == 'user':
        if caller != arn or ':' in principal_id: raise ValueError('assumer identity unavailable')
        item = iam.get_user(UserName=name)['User']
        if item.get('Arn') != arn or item.get('UserId') != principal_id: raise ValueError('assumer identity unavailable')
    else:
        prefix = f'arn:aws:sts::{ACCOUNT}:assumed-role/{name}/'
        if not caller.startswith(prefix) or not caller[len(prefix):] or '/' in caller[len(prefix):] or ':' not in principal_id or principal_id.split(':', 1)[1] != caller[len(prefix):]:
            raise ValueError('assumer identity unavailable')
        item = iam.get_role(RoleName=name)['Role']
        if item.get('Arn') != arn or item.get('RoleId') != principal_id.split(':', 1)[0]: raise ValueError('assumer identity unavailable')
    return arn
