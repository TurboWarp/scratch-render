// See batch.vert. The math is the same as in sprite.frag.
precision mediump float;

uniform sampler2D u_skins[SKIN_COUNT];

in vec2 v_texCoord;
flat in vec4 v_info;
flat in vec4 v_look;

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

// textureLod() instead of texture(): derivatives do not exist inside of branches, so with texture() some drivers
// read all of the textures for every pixel. There are no mipmaps, so the result is the same.
vec4 readSkin(int slot, vec2 texCoord)
{
	#if SKIN_COUNT == 1
	return textureLod(u_skins[0], texCoord, 0.0);
	#else
	switch (slot) {
SKIN_CASES
	}
	return vec4(0.0);
	#endif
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
	fragColor = readSkin(int(v_info.z), v_texCoord);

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
