import {defineConfig, globalIgnores} from 'eslint/config';
import js from '@eslint/js';
import globals from 'globals';

export default defineConfig(
    globalIgnores([
        'dist/',
        'playground/',
        'tap-snapshots/',
        '.nyc_output/',
        'coverage/'
    ]),

    {
        files: ['**/*.{js,mjs}'],
        extends: [js.configs.recommended],
        rules: {
            'no-unused-vars': ['error', {
                args: 'none',
                caughtErrors: 'none',
                varsIgnorePattern: '^_',
                ignoreRestSiblings: true
            }]
        }
    },

    {
        files: ['*.js', 'test/**/*.js'],
        ignores: ['test/helper/page-util.js'],
        languageOptions: {
            sourceType: 'commonjs',
            globals: globals.node
        }
    },
    {
        files: ['**/*.mjs'],
        languageOptions: {
            sourceType: 'module',
            globals: globals.nodeBuiltin
        }
    },

    {
        files: ['src/**/*.js'],
        languageOptions: {
            sourceType: 'commonjs',
            globals: globals.browser
        }
    },

    // Plain script loaded by the integration test pages
    {
        files: ['test/helper/page-util.js'],
        languageOptions: {
            sourceType: 'script',
            globals: globals.browser
        }
    }
);
