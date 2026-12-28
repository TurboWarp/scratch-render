// See batch.vert. The math is the same as in sprite.frag.
precision mediump float;

uniform sampler2D u_skins[SKIN_COUNT];

in vec2 v_texCoord;
flat in vec4 v_info;
flat in vec4 v_look;
flat in vec4 v_distortion;
flat in vec4 v_skinPart;
flat in highp vec4 v_clip;

out vec4 fragColor;

const float epsilon = 1e-3;

#ifdef ENABLE_color
// These are explained in sprite.frag.
vec3 convertRGB2HSV(vec3 rgb)
{
	const vec4 hueOffsets = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
	vec4 temp1 = rgb.b > rgb.g ? vec4(rgb.bg, hueOffsets.wz) : vec4(rgb.gb, hueOffsets.xy);
	vec4 temp2 = rgb.r > temp1.x ? vec4(rgb.r, temp1.yzx) : vec4(temp1.xyw, rgb.r);
	float m = min(temp2.y, temp2.w);
	float C = temp2.x - m;
	float V = temp2.x;
	return vec3(
		abs(temp2.z + (temp2.w - temp2.y) / (6.0 * C + epsilon)),
		C / (temp2.x + epsilon),
		V);
}

vec3 convertHue2RGB(float hue)
{
	float r = abs(hue * 6.0 - 3.0) - 1.0;
	float g = 2.0 - abs(hue * 6.0 - 2.0);
	float b = 2.0 - abs(hue * 6.0 - 4.0);
	return clamp(vec3(r, g, b), 0.0, 1.0);
}

vec3 convertHSV2RGB(vec3 hsv)
{
	vec3 rgb = convertHue2RGB(hsv.x);
	float c = hsv.z * hsv.y;
	return rgb * c + hsv.z - c;
}
#endif // ENABLE_color
// Effects that change where the skin is read. Bits of EFFECT_FISHEYE and so on.
const vec2 kCenter = vec2(0.5, 0.5);

vec2 distort(int effects, vec2 texcoord0)
{
	#ifdef ENABLE_mosaic
	if ((effects & 32) != 0) {
		texcoord0 = fract(v_distortion.w * texcoord0);
	}
	#endif // ENABLE_mosaic

	#ifdef ENABLE_pixelate
	if ((effects & 16) != 0) {
		vec2 pixelTexelSize = v_skinPart.xy / v_distortion.z;
		texcoord0 = (floor(texcoord0 * pixelTexelSize) + kCenter) / pixelTexelSize;
	}
	#endif // ENABLE_pixelate

	#ifdef ENABLE_whirl
	if ((effects & 8) != 0) {
		const float kRadius = 0.5;
		vec2 offset = texcoord0 - kCenter;
		float offsetMagnitude = length(offset);
		float whirlFactor = max(1.0 - (offsetMagnitude / kRadius), 0.0);
		float whirlActual = v_distortion.y * whirlFactor * whirlFactor;
		float sinWhirl = sin(whirlActual);
		float cosWhirl = cos(whirlActual);
		mat2 rotationMatrix = mat2(
			cosWhirl, -sinWhirl,
			sinWhirl, cosWhirl
		);
		texcoord0 = rotationMatrix * offset + kCenter;
	}
	#endif // ENABLE_whirl

	#ifdef ENABLE_fisheye
	if ((effects & 4) != 0) {
		vec2 vec = (texcoord0 - kCenter) / kCenter;
		float vecLength = length(vec);
		float r = pow(min(vecLength, 1.0), v_distortion.x) * max(1.0, vecLength);
		vec2 unit = vec / vecLength;
		texcoord0 = kCenter + r * unit * kCenter;
	}
	#endif // ENABLE_fisheye

	#if defined(ENABLE_whirl) || defined(ENABLE_fisheye)
	if ((effects & 512) != 0) { // EFFECT_PART_TEXTURE_DISTORTED
		texcoord0 = (texcoord0 - v_skinPart.xy) * v_skinPart.zw;
	}
	#endif

	return texcoord0;
}

// textureLod() instead of texture(): derivatives do not exist inside of branches, so with texture() some drivers
// read all of the textures for every pixel. There are no mipmaps, so the result is the same.
vec4 readSkin(int slot, vec2 texCoord)
{
	switch (slot) {
SKIN_CASES
	}
	return vec4(0.0);
}

void main()
{
	#ifdef ENABLE_lines
	if (v_info.w < 0.0) {
		float d = ((v_texCoord.x - clamp(v_texCoord.x, 0.0, v_info.y)) * 0.5) + 0.5;
		float line = distance(vec2(0.5), vec2(d, v_texCoord.y)) * 2.0;
		line -= ((v_info.x - 1.0) * 0.5);
		fragColor = v_look * clamp(1.0 - line, 0.0, 1.0);
		return;
	}
	#endif // ENABLE_lines

	int effects = int(v_info.w);

	#ifdef ENABLE_clip
	if ((effects & 128) != 0) { // EFFECT_CLIP
		if (any(lessThan(gl_FragCoord.xy, v_clip.xy)) || any(greaterThan(gl_FragCoord.xy, v_clip.zw))) discard;
	}
	#endif // ENABLE_clip

	fragColor = readSkin(int(v_info.z), distort(effects, v_texCoord));

	// Large sprites are often mostly empty. The rest would not change anything there, but still take time.
	if (fragColor == vec4(0.0)) discard;

	// Bits of EFFECT_COLOR and EFFECT_BRIGHTNESS
	if ((effects & 3) != 0) {
		fragColor.rgb = clamp(fragColor.rgb / (fragColor.a + epsilon), 0.0, 1.0);

		#ifdef ENABLE_color
		if ((effects & 1) != 0) {
			vec3 hsv = convertRGB2HSV(fragColor.xyz);
			const float minLightness = 0.11 / 2.0;
			const float minSaturation = 0.09;
			if (hsv.z < minLightness) hsv = vec3(0.0, 1.0, minLightness);
			else if (hsv.y < minSaturation) hsv = vec3(0.0, minSaturation, hsv.z);
			hsv.x = mod(hsv.x + v_look.x, 1.0);
			if (hsv.x < 0.0) hsv.x += 1.0;
			fragColor.rgb = convertHSV2RGB(hsv);
		}
		#endif // ENABLE_color

		if ((effects & 2) != 0) {
			fragColor.rgb = clamp(fragColor.rgb + vec3(v_look.y), vec3(0), vec3(1));
		}

		fragColor.rgb *= fragColor.a + epsilon;
	}

	// Ghost. 1 if the effect is not used, which changes nothing.
	fragColor *= v_look.z;
}
