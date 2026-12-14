import { trailerNoAgentAttribution } from './commitlint.agent-trailers.js';

export default {
  extends: ['@commitlint/config-conventional'],
  plugins: [
    {
      rules: {
        'trailer-no-agent-attribution': trailerNoAgentAttribution,
      },
    },
  ],
  rules: {
    'trailer-no-agent-attribution': [2, 'always'],
  },
};
