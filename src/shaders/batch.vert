// Draws many sprites, and pen lines between them, with one draw call. See SpriteBatcher.js for the attributes.
// WebGL 2 only. The math is the same as in sprite.vert, so that everything ends up on the same pixels.
precision highp float;

uniform mat4 u_projectionMatrix;
uniform vec2 u_stageSize;

layout(location = 0) in vec2 a_position;
layout(location = 1) in vec4 a_shape;
layout(location = 2) in vec4 a_info;
layout(location = 3) in vec4 a_look;
layout(location = 4) in vec4 a_distortion;
layout(location = 5) in vec2 a_skinSize;
layout(location = 6) in vec4 a_part;
layout(location = 7) in vec4 a_clip;

out vec2 v_texCoord;
flat out vec4 v_info;
flat out vec4 v_look;
flat out vec4 v_distortion;
flat out vec2 v_skinSize;
flat out vec4 v_clip;

const float epsilon = 1e-3;

void main() {
	v_info = a_info;
	v_look = a_look;
	v_distortion = a_distortion;
	v_skinSize = a_skinSize;
	v_clip = a_clip;

	#ifdef ENABLE_lines
	if (a_info.w < 0.0) {
		// See DRAW_MODE_line in sprite.vert for explanations.
		float thickness = a_info.x;
		float lineLength = a_info.y;
		// Pen lines on their own are drawn as a triangle strip. X is flipped so that the diagonal is the same.
		vec2 corner = vec2(0.5 - a_position.x, a_position.y + 0.5);
		vec2 position = corner;
		float expandedRadius = (thickness * 0.5) + 1.4142135623730951;
		v_texCoord.x = mix(0.0, lineLength + (expandedRadius * 2.0), corner.x) - expandedRadius;
		v_texCoord.y = ((corner.y - 0.5) * expandedRadius) + 0.5;
		position.x *= lineLength + (2.0 * expandedRadius);
		position.y *= 2.0 * expandedRadius;
		position -= expandedRadius;
		vec2 pointDiff = a_shape.zw;
		pointDiff.x = (abs(pointDiff.x) < epsilon && abs(pointDiff.y) < epsilon) ? epsilon : pointDiff.x;
		vec2 normalized = pointDiff / max(lineLength, epsilon);
		position = mat2(normalized.x, normalized.y, -normalized.y, normalized.x) * position;
		position += a_shape.xy;
		position *= 2.0 / u_stageSize;
		gl_Position = vec4(position, 0, 1);
		return;
	}
	#endif // ENABLE_lines

	vec2 position = a_position;
	v_texCoord = vec2(0.5 - a_position.x, a_position.y + 0.5);
	if ((int(a_info.w) & 64) != 0) { // EFFECT_PART
		v_texCoord = vec2(
			v_texCoord.x < 0.5 ? a_part.x : a_part.z,
			v_texCoord.y < 0.5 ? a_part.y : a_part.w
		);
		position = vec2(0.5 - v_texCoord.x, v_texCoord.y - 0.5);
		if ((int(a_info.w) & 256) != 0) { // EFFECT_PART_TEXTURE
			v_texCoord = (v_texCoord - a_distortion.xy) * a_distortion.zw;
		}
	}

	mat4 modelMatrix = mat4(
		a_shape.x, a_shape.y, 0.0, 0.0,
		a_shape.z, a_shape.w, 0.0, 0.0,
		0.0, 0.0, 0.0, 0.0,
		a_info.x, a_info.y, 0.0, 1.0
	);
	gl_Position = u_projectionMatrix * modelMatrix * vec4(position, 0, 1);
}
