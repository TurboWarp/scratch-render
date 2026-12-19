const CopyWebpackPlugin = require('copy-webpack-plugin');
const path = require('path');

const base = {
    mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    devtool: 'cheap-module-source-map',
    module: {
        rules: [
            {
                test: /\.woff2$/,
                type: 'asset/inline'
            }
        ]
    }
};

module.exports = [
    // Playground
    Object.assign({}, base, {
        target: 'web',
        devServer: {
            static: false,
            host: '0.0.0.0',
            port: process.env.PORT || 8361
        },
        entry: {
            playground: './src/playground/playground.js',
            queryPlayground: './src/playground/queryPlayground.js'
        },
        output: {
            path: path.resolve('playground'),
            filename: '[name].js'
        },
        plugins: [
            new CopyWebpackPlugin({
                patterns: [
                    {
                        context: 'src/playground',
                        from: '*.+(html|css)'
                    }
                ]
            })
        ]
    }),
    // Used by the integration tests
    Object.assign({}, base, {
        target: 'web',
        entry: {
            'scratch-render': './src/index.js'
        },
        output: {
            library: {
                name: 'ScratchRender',
                type: 'umd'
            },
            path: path.resolve('playground'),
            filename: '[name].js'
        }
    })
];
