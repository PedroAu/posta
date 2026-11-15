import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / 'infra/aws/posta-host.json'
GENERATOR = ROOT / 'scripts/prepare-aws-template.py'
SOURCE_POLICY = ROOT / 'infra/iam/posta-ses-runtime-us-east-2.json'


def action_list(statement):
    value = statement.get('Action', [])
    return value if isinstance(value, list) else [value]


class PrepareAwsTemplateTest(unittest.TestCase):
    def test_generator_reproduces_reviewed_template_without_deploying(self):
        with tempfile.TemporaryDirectory(prefix='posta-host-template-') as directory:
            root = Path(directory)
            (root / 'scripts').mkdir()
            (root / 'infra/iam').mkdir(parents=True)
            (root / 'infra/aws').mkdir(parents=True)
            shutil.copy2(GENERATOR, root / 'scripts/prepare-aws-template.py')
            shutil.copy2(SOURCE_POLICY, root / 'infra/iam/posta-ses-runtime-us-east-2.json')

            result = subprocess.run(
                [sys.executable, str(root / 'scripts/prepare-aws-template.py')],
                cwd=root,
                check=True,
                capture_output=True,
                text=True,
                timeout=10,
            )

            self.assertEqual(result.stderr, '')
            self.assertIn('no resources deployed', result.stdout)
            generated = json.loads((root / 'infra/aws/posta-host.json').read_text(encoding='utf-8'))
            reviewed = json.loads(TEMPLATE.read_text(encoding='utf-8'))
            self.assertEqual(generated, reviewed)

    def test_instance_profile_cannot_send_or_assume_a_sending_role(self):
        template = json.loads(TEMPLATE.read_text(encoding='utf-8'))
        role = template['Resources']['InstanceRole']
        policies = {item['PolicyName']: item['PolicyDocument'] for item in role['Properties']['Policies']}

        self.assertEqual(set(policies), {'PostaSESObservation', 'PostaFiles'})
        statements = [statement for policy in policies.values() for statement in policy['Statement']]
        allowed_actions = {
            action
            for statement in statements
            if statement['Effect'] == 'Allow'
            for action in action_list(statement)
        }
        self.assertFalse(any(action.startswith('ses:Send') for action in allowed_actions))
        self.assertNotIn('sts:AssumeRole', allowed_actions)

        denies = [statement for statement in statements if statement.get('Sid') == 'DenyHostWideSesSend']
        self.assertEqual(denies, [{
            'Sid': 'DenyHostWideSesSend',
            'Effect': 'Deny',
            'Action': 'ses:Send*',
            'Resource': '*',
        }])
        self.assertNotIn('SenderEmail', template['Parameters'])

        trust = role['Properties']['AssumeRolePolicyDocument']['Statement']
        self.assertEqual(trust, [{
            'Effect': 'Allow',
            'Principal': {'Service': 'ec2.amazonaws.com'},
            'Action': 'sts:AssumeRole',
        }])
        self.assertEqual(
            template['Resources']['InstanceProfile']['Properties']['Roles'],
            [{'Ref': 'InstanceRole'}],
        )

        role_context = role['Metadata']['com.aws.cloudformation.Context']
        profile_context = template['Resources']['InstanceProfile']['Metadata']['com.aws.cloudformation.Context']
        self.assertIn('Deny every SES send action on the host-wide identity.', role_context['must'])
        self.assertIn('Never grant SES send or role assumption through this profile.', profile_context['must'])


if __name__ == '__main__':
    unittest.main()
