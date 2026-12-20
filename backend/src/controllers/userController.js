import User from '../models/User.js';
import Status from '../models/Status.js';
import Conversation from '../models/Conversation.js';
import { normalizeUsername, validateUsernameFormat } from '../utils/username.js';

export const syncUser = async (req, res) => {
  try {
    const auth0Id = req.auth.payload.sub; 
    
    const { email, displayName, avatarUrl, techDiscipline } = req.body;

    const validAvatar = (avatarUrl && typeof avatarUrl === 'string' && !avatarUrl.includes('placeholder') && !avatarUrl.includes('ui-avatars')) ? avatarUrl.trim() : '/default-avatar.svg';

    let user = await User.findOne({ auth0Id });
    
    if (!user) {
      user = await User.create({ auth0Id, email, displayName, avatarUrl: validAvatar, techDiscipline });
    } else {
      // Only update email unconditionally
      user.email = email;
      // Do not overwrite user's custom avatar or display name if they already exist
      if (!user.avatarUrl || user.avatarUrl.includes('ui-avatars') || user.avatarUrl.includes('placeholder')) {
        user.avatarUrl = validAvatar;
      }
      if (!user.displayName) user.displayName = displayName;
      if (techDiscipline && !user.techDiscipline) user.techDiscipline = techDiscipline;
      if (user.username && !user.hasCompletedProfile) user.hasCompletedProfile = true;
      await user.save();
    }

    await user.populate('blockedUsers', '_id displayName username avatarUrl techDiscipline about');

    res.status(200).json(user);
  } catch (error) {
    console.error('Error syncing user:', error);
    res.status(500).json({ message: 'Internal server error during user sync' });
  }
};

export const getAllUsers = async (req, res) => {
    try {
        const users = await User.find().select('-__v');
        res.status(200).json(users);
    } catch (error) {
        console.error("Error fetching users:", error);
        res.status(500).json({ error: 'Failed to fetch users' });
    }
};

export const updateProfile = async (req, res) => {
    try {
        const auth0Id = req.auth.payload.sub;
        const { displayName, avatarUrl, about, techDiscipline, githubProfile, linkedinProfile, portfolioUrl, verificationProof, hasCompletedProfile, readReceipts, username } = req.body;

        const updateData = {};
        if (displayName !== undefined) updateData.displayName = displayName;
        if (avatarUrl !== undefined) updateData.avatarUrl = avatarUrl;
        if (about !== undefined) updateData.about = about;
        if (techDiscipline !== undefined) updateData.techDiscipline = techDiscipline;
        if (githubProfile !== undefined) updateData.githubProfile = githubProfile;
        if (linkedinProfile !== undefined) updateData.linkedinProfile = linkedinProfile;
        if (portfolioUrl !== undefined) updateData.portfolioUrl = portfolioUrl;
        if (verificationProof !== undefined) updateData.verificationProof = verificationProof;
        if (hasCompletedProfile !== undefined) updateData.hasCompletedProfile = hasCompletedProfile;
        if (readReceipts !== undefined) updateData.readReceipts = readReceipts;
        
        if (username !== undefined) {
            const cleanUsername = normalizeUsername(username);
            const validation = validateUsernameFormat(cleanUsername);
            if (!validation.isValid) {
                return res.status(400).json({ message: validation.error });
            }

            // Check if username is already taken by another user
            const existing = await User.findOne({
                username: cleanUsername,
                auth0Id: { $ne: auth0Id }
            });
            if (existing) {
                return res.status(409).json({ message: `@${cleanUsername} is already taken. Please choose another.` });
            }

            updateData.username = cleanUsername;
            updateData.hasCompletedProfile = true;
        }

        const user = await User.findOneAndUpdate(
            { auth0Id },
            { $set: updateData },
            { new: true, runValidators: true }
        );

        if (!user) return res.status(404).json({ message: 'User not found' });
        res.status(200).json(user);
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ message: 'Username is already taken. Please choose another.' });
        }
        if (error.name === 'ValidationError') {
            return res.status(400).json({ message: error.message });
        }
        console.error('Error updating profile:', error);
        res.status(500).json({ message: 'Internal server error updating profile' });
    }
};

export const checkUsernameAvailability = async (req, res) => {
    try {
        const { username } = req.query;
        if (!username) {
            return res.status(400).json({ available: false, message: 'Username is required.' });
        }

        const cleanUsername = normalizeUsername(username);
        const validation = validateUsernameFormat(cleanUsername);
        if (!validation.isValid) {
            return res.status(200).json({ 
                available: false, 
                normalized: cleanUsername,
                message: validation.error 
            });
        }

        const auth0Id = req.auth.payload.sub;
        const existing = await User.findOne({ 
            username: cleanUsername, 
            auth0Id: { $ne: auth0Id } 
        });

        if (existing) {
            return res.status(200).json({ 
                available: false, 
                normalized: cleanUsername,
                message: `@${cleanUsername} is already taken.` 
            });
        }

        return res.status(200).json({ 
            available: true, 
            normalized: cleanUsername,
            message: `@${cleanUsername} is available!` 
        });
    } catch (error) {
        console.error('Error checking username availability:', error);
        res.status(500).json({ available: false, message: 'Server error checking username.' });
    }
};

export const searchByUsername = async (req, res) => {
    try {
        const rawInput = req.query.username || req.query.q || '';
        if (!rawInput || typeof rawInput !== 'string') {
            return res.status(200).json([]);
        }
        const cleanQuery = rawInput.trim().replace(/^@+/, '');
        if (!cleanQuery) {
            return res.status(200).json([]);
        }
        const auth0Id = req.auth?.payload?.sub;
        let currentUser = null;
        if (auth0Id) {
            currentUser = await User.findOne({ auth0Id }).select('_id');
        }

        const escaped = cleanQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const compactEscaped = cleanQuery.replace(/\s+/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

        // Find users whose username, displayName, or email matches query
        const results = await User.find({
            $or: [
                { username: { $regex: compactEscaped, $options: 'i' } },
                { displayName: { $regex: escaped, $options: 'i' } },
                { displayName: { $regex: compactEscaped, $options: 'i' } },
                { email: { $regex: escaped, $options: 'i' } }
            ]
        }).select('_id displayName username email avatarUrl techDiscipline onlineStatus').limit(25);

        // Map isSelf if the result matches the current user
        const mapped = results.map(u => ({
            ...u.toObject(),
            isSelf: currentUser?._id && u._id.toString() === currentUser._id.toString()
        }));

        const sorted = [...mapped].sort((a, b) => {
            const aUser = (a.username || '').toLowerCase();
            const bUser = (b.username || '').toLowerCase();
            const aDisp = (a.displayName || '').toLowerCase();
            const bDisp = (b.displayName || '').toLowerCase();
            const q = cleanQuery.toLowerCase();
            const qCompact = q.replace(/\s+/g, '');

            if ((aUser === qCompact || aDisp === q) && (bUser !== qCompact && bDisp !== q)) return -1;
            if ((bUser === qCompact || bDisp === q) && (aUser !== qCompact && aDisp !== q)) return 1;

            const aStarts = aUser.startsWith(qCompact) || aDisp.startsWith(q);
            const bStarts = bUser.startsWith(qCompact) || bDisp.startsWith(q);
            if (aStarts && !bStarts) return -1;
            if (!aStarts && bStarts) return 1;

            return aDisp.localeCompare(bDisp);
        });

        res.status(200).json(sorted);
    } catch (error) {
        console.error('Error searching users:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

export const blockUser = async (req, res) => {
    try {
        const auth0Id = req.auth?.payload?.sub;
        const { targetUserId } = req.params;

        const currentUser = await User.findOne({
            $or: [
                { auth0Id },
                { _id: mongoose.isValidObjectId(auth0Id) ? auth0Id : null },
                { email: req.auth?.payload?.email }
            ].filter(Boolean)
        });
        if (!currentUser) return res.status(404).json({ message: 'User not found' });

        if (currentUser._id.toString() === targetUserId) {
            return res.status(400).json({ message: 'You cannot block yourself' });
        }

        const targetUser = await User.findById(targetUserId);
        if (!targetUser) return res.status(404).json({ message: 'Target user not found' });

        if (!currentUser.blockedUsers) {
            currentUser.blockedUsers = [];
        }

        const alreadyBlocked = currentUser.blockedUsers.some(id => id.toString() === targetUserId);
        if (!alreadyBlocked) {
            currentUser.blockedUsers.push(targetUserId);
            await currentUser.save();
        }

        await currentUser.populate('blockedUsers', '_id displayName username avatarUrl techDiscipline about');

        res.status(200).json({ 
            success: true, 
            message: `User ${targetUser.displayName || targetUser.username} blocked`, 
            blockedUsers: currentUser.blockedUsers 
        });
    } catch (error) {
        console.error('Error blocking user:', error);
        res.status(500).json({ message: 'Internal server error while blocking user' });
    }
};

export const unblockUser = async (req, res) => {
    try {
        const auth0Id = req.auth?.payload?.sub;
        const { targetUserId } = req.params;

        const currentUser = await User.findOne({
            $or: [
                { auth0Id },
                { _id: mongoose.isValidObjectId(auth0Id) ? auth0Id : null },
                { email: req.auth?.payload?.email }
            ].filter(Boolean)
        });
        if (!currentUser) return res.status(404).json({ message: 'User not found' });

        if (!currentUser.blockedUsers) {
            currentUser.blockedUsers = [];
        }

        currentUser.blockedUsers = currentUser.blockedUsers.filter(id => id.toString() !== targetUserId);
        await currentUser.save();

        await currentUser.populate('blockedUsers', '_id displayName username avatarUrl techDiscipline about');

        res.status(200).json({ 
            success: true, 
            message: 'User unblocked successfully', 
            blockedUsers: currentUser.blockedUsers 
        });
    } catch (error) {
        console.error('Error unblocking user:', error);
        res.status(500).json({ message: 'Internal server error while unblocking user' });
    }
};

export const getBlockedUsers = async (req, res) => {
    try {
        const auth0Id = req.auth?.payload?.sub;
        const currentUser = await User.findOne({
            $or: [
                { auth0Id },
                { _id: mongoose.isValidObjectId(auth0Id) ? auth0Id : null },
                { email: req.auth?.payload?.email }
            ].filter(Boolean)
        }).populate('blockedUsers', '_id displayName username avatarUrl techDiscipline about');
        if (!currentUser) return res.status(404).json({ message: 'User not found' });

        res.status(200).json(currentUser.blockedUsers || []);
    } catch (error) {
        console.error('Error fetching blocked users:', error);
        res.status(500).json({ message: 'Internal server error fetching blocked users' });
    }
};

export const lookupUser = async (req, res) => {
    try {
        const { identifier } = req.query;
        if (!identifier || typeof identifier !== 'string') {
            return res.status(400).json({ message: 'Username or email identifier is required.' });
        }
        const cleanIdentifier = identifier.trim().toLowerCase();
        const cleanUsername = normalizeUsername(identifier);

        const user = await User.findOne({
            $or: [
                { email: cleanIdentifier },
                { username: cleanUsername }
            ]
        }).select('email username displayName avatarUrl');

        if (!user) {
            return res.status(404).json({ message: 'No account found with that username or email.' });
        }

        res.status(200).json({
            email: user.email,
            username: user.username,
            displayName: user.displayName,
            avatarUrl: user.avatarUrl
        });
    } catch (error) {
        console.error('Error in lookupUser:', error);
        res.status(500).json({ message: 'Internal server error during user lookup' });
    }
};

export const deleteAccount = async (req, res) => {
    try {
        const auth0Id = req.auth.payload.sub;
        const currentUser = await User.findOne({ auth0Id });
        if (!currentUser) return res.status(404).json({ message: 'User not found' });

        const userId = currentUser._id;
        // Delete user's statuses
        await Status.deleteMany({ uploader: userId });
        // Remove from blockedUsers of other users
        await User.updateMany(
            { blockedUsers: userId },
            { $pull: { blockedUsers: userId } }
        );
        // Remove user from conversations
        await Conversation.updateMany(
            { participants: userId },
            { $pull: { participants: userId } }
        );
        // Delete the user record
        await User.findByIdAndDelete(userId);

        res.status(200).json({ success: true, message: 'Account permanently deleted' });
    } catch (error) {
        console.error('Error deleting account:', error);
        res.status(500).json({ message: 'Internal server error while deleting account' });
    }
};
