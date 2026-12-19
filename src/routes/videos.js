'use strict';

/**
 * Video generation.
 *
 *   POST /v1/videos/generations
 *
 * Asynchronous by default (202 + job object) because rendering typically
 * takes minutes. Pass "async": false to wait up to SYNC_WAIT_MAX_MS.
 */

const express = require('express');
const config = require('../config');
const { requireScope } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { methodNotAllowed } = require('../middleware/errorHandler');
const { serializeJob } = require('../serializers');
const { z, metadataSchema, referenceSchema, imageUrlSchema, videoReferenceImagesSchema, normalizeReferenceImages, MAX_VIDEO_REFS: MAX_REFS } = require('./helpers');
const { submitGeneration } = require('./generation');

const router = express.Router();

// The aspect ratios Muse Video 2 makes (asked for in the prompt).
const VIDEO_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
const VIDEO_MODES = ['text_to_video', 'image_to_video', 'video_to_video'];

const videoRequestSchema = z
  .object({
    prompt: z.string().trim().min(1).max(4000),
    model: z.string().max(64).optional(),
    mode: z.enum(VIDEO_MODES).optional(),
    aspect_ratio: z.enum(VIDEO_ASPECT_RATIOS).default('16:9'),
    // One continuous clip (Muse Video 2 makes up to 30s); no stitching on our side.
    duration: z.number().int().min(3).max(config.jobs.video.maxDurationSec).default(5),
    style: z.string().trim().max(500).optional(),
    negative_prompt: z.string().trim().max(1000).optional(),
    first_frame_image: imageUrlSchema.optional(),
    // Closing frame: attached after reference_images; the clip should end on it (best effort).
    last_frame_image: imageUrlSchema.optional(),
    reference_images: videoReferenceImagesSchema.optional(),
    // One video, or several in reference_videos ([Reference Video n] in the prompt).
    reference_video: referenceSchema.optional(),
    reference_videos: z.array(referenceSchema).min(1).max(config.storage.maxReferenceVideos).optional(),
    // Voice or music clips ([Reference Audio n] in the prompt): a voice to keep, a song or line to reuse.
    reference_audios: z.array(referenceSchema).min(1).max(config.storage.maxReferenceAudios).optional(),
    async: z.boolean().default(true),
    webhook_url: z.string().max(2048).optional(),
    metadata: metadataSchema.optional()
  })
  .strict()
  .refine((b) => !(b.reference_video && b.reference_videos), {
    message: 'Provide either reference_video or reference_videos, not both',
    path: ['reference_videos']
  })
  .refine((b) => (b.first_frame_image ? 1 : 0) + (b.last_frame_image ? 1 : 0) + (b.reference_images?.length || 0) <= MAX_REFS, {
    message: `At most ${MAX_REFS} reference images in total`,
    path: ['reference_images']
  })
  .refine((b) => !b.mode || b.mode !== 'image_to_video' || b.first_frame_image || b.last_frame_image || b.reference_images?.length, {
    message: 'image_to_video requires at least one reference image',
    path: ['first_frame_image']
  })
  .refine((b) => !b.mode || b.mode !== 'video_to_video' || b.reference_video || b.reference_videos, {
    message: 'video_to_video requires reference_video or reference_videos',
    path: ['reference_video']
  })
  .refine((b) => b.mode !== 'text_to_video' || !(b.first_frame_image || b.last_frame_image || b.reference_images || b.reference_video || b.reference_videos), {
    message: 'text_to_video cannot be combined with reference images or videos',
    path: ['mode']
  });

router
  .route('/generations')
  .post(requireScope('videos'), validate(videoRequestSchema), async (req, res) => {
    const body = req.valid.body;
    const referenceImages = [
      ...(body.first_frame_image ? [{ value: body.first_frame_image, param: 'first_frame_image', hint: { type: 'image', role: 'first_frame' } }] : []),
      ...normalizeReferenceImages(body.reference_images),
      ...(body.last_frame_image ? [{ value: body.last_frame_image, param: 'last_frame_image', hint: { type: 'image', role: 'last_frame' } }] : [])
    ];
    const referenceVideos = body.reference_videos
      ? body.reference_videos.map((value, i) => ({ value, param: `reference_videos[${i}]` }))
      : (body.reference_video ? [{ value: body.reference_video, param: 'reference_video' }] : []);
    const referenceAudios = (body.reference_audios || []).map((value, i) => ({ value, param: `reference_audios[${i}]` }));
    await submitGeneration(req, res, {
      type: 'video',
      sync: body.async === false,
      params: {
        model: body.model || null,
        mode: body.mode || (referenceVideos.length ? 'video_to_video' : referenceImages.length ? 'image_to_video' : 'text_to_video'),
        aspect_ratio: body.aspect_ratio,
        duration: body.duration,
        style: body.style || null,
        negative_prompt: body.negative_prompt || null,
        reference_image_hints: referenceImages.map((item) => item.hint)
      },
      references: {
        images: referenceImages.map((item) => item.value),
        imageParams: referenceImages.map((item) => item.param),
        videos: referenceVideos,
        audios: referenceAudios
      },
      onSucceeded: (job, response) => response.status(200).json(serializeJob(job))
    });
  })
  .all(methodNotAllowed(['POST']));

module.exports = router;
module.exports.VIDEO_ASPECT_RATIOS = VIDEO_ASPECT_RATIOS;
module.exports.VIDEO_MODES = VIDEO_MODES;
module.exports.videoRequestSchema = videoRequestSchema;
