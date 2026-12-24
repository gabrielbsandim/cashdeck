module.exports = {
  extends: ['@commitlint/config-conventional'],
  // Dependabot writes release notes into the body.
  ignores: [message => /^Signed-off-by: dependabot\[bot\]/m.test(message)],
  rules: {
    'body-empty': [2, 'always'],
  },
}
