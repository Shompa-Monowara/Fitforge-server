import type { Request, Response, NextFunction } from "express";

const express = require("express");
const dotenv = require("dotenv");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const cors = require("cors");
const { createRemoteJWKSet, jwtVerify } = require("jose-cjs");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const Groq = require("groq-sdk");

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

app.use(
  cors({
    origin: process.env.CLIENT_URL,
    credentials: true,
  })
);

app.use(express.json());

const client = new MongoClient(process.env.MONGODB_URI as string, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

const JWKS = createRemoteJWKSet(
  new URL(`${process.env.CLIENT_URL}/api/auth/jwks`)
);

interface AuthRequest extends Request {
  user?: any;
}

const verifyToken = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).send({ success: false, message: "Unauthorized Access" });
    }

    const token = authHeader.split(" ")[1];

    if (!token) {
      return res.status(401).send({ success: false, message: "Unauthorized Access" });
    }

    const { payload } = await jwtVerify(token, JWKS);
    req.user = payload;
    next();
  } catch (error) {
    console.error("JWT Verify Error:", error);
    return res.status(401).send({ success: false, message: "Unauthorized Access" });
  }
};

// ---------------------------------------------
// Gemini AI Setup
// ---------------------------------------------
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY as string);
const geminiModel = genAI.getGenerativeModel({ model: "gemini-flash-latest" });

// ---------------------------------------------
// Groq AI Setup (used for the Chat Assistant — fast streaming)
// ---------------------------------------------
const groqClient = new Groq({ apiKey: process.env.GROQ_API_KEY as string });
const GROQ_MODEL = "llama-3.3-70b-versatile";

let isConnected = false;

const db = client.db("fitforgedb");

const plansCollection = db.collection("plans");
const userLogsCollection = db.collection("userLogs");
const chatHistoryCollection = db.collection("chatHistory");
const generatedContentCollection = db.collection("generatedContent");
const blogPostsCollection = db.collection("blogPosts");
const usersCollection = db.collection("users");
const newsletterCollection = db.collection("newsletterSubscribers");
const contactMessagesCollection = db.collection("contactMessages");

async function run() {
  try {
    if (!isConnected) {
      await client.connect();
      isConnected = true;
      console.log("MongoDB Connected");
      await seedBlogPosts();
    }
  } catch (error) {
    console.error("MongoDB Error:", error);
  }
}

app.use(async (req: Request, res: Response, next: NextFunction) => {
  try {
    await run();
    next();
  } catch (error) {
    res.status(500).send({ success: false, message: "Database connection failed" });
  }
});

// ===============================================
// PLANS CRUD
// ===============================================

app.get("/plans", async (req: Request, res: Response) => {
  try {
    const {
      search,
      goal,
      difficulty,
      sortBy,
      page = "1",
      limit = "8",
    } = req.query;

    const query: any = { status: "approved" };

    if (search) {
      query.title = { $regex: search as string, $options: "i" };
    }
    if (goal) query.goal = goal;
    if (difficulty) query.difficulty = difficulty;

    let sortOption: any = { createdAt: -1 };
    if (sortBy === "popularity") sortOption = { rating: -1 };
    if (sortBy === "duration") sortOption = { durationWeeks: 1 };
    if (sortBy === "rating") sortOption = { rating: -1 };

    const pageNum = Number(page);
    const limitNum = Number(limit);
    const skip = (pageNum - 1) * limitNum;

    const total = await plansCollection.countDocuments(query);
    const plans = await plansCollection
      .find(query)
      .sort(sortOption)
      .skip(skip)
      .limit(limitNum)
      .toArray();

    res.send({
      success: true,
      plans,
      total,
      page: pageNum,
      totalPages: Math.ceil(total / limitNum),
    });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

app.get("/plans/:id", async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const plan = await plansCollection.findOne({ _id: new ObjectId(id) });

    if (!plan || plan.status !== "approved") {
      return res.status(404).send({ success: false, message: "Plan Not Found" });
    }

    const related = await plansCollection
      .find({ goal: plan.goal, status: "approved", _id: { $ne: new ObjectId(id) } })
      .limit(3)
      .toArray();

    res.send({ success: true, plan, related });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

app.post("/plans", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const planData = req.body;
    planData.createdBy = req.user.email;
    planData.createdAt = new Date();
    planData.rating = planData.rating || 0;
    planData.reviews = planData.reviews || [];
    planData.status = "pending";

    const result = await plansCollection.insertOne(planData);

    res.status(201).send({
      success: true,
      message: "Plan submitted for review. It will be visible once approved by an admin.",
      insertedId: result.insertedId,
    });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

app.get("/plans/mine/list", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const plans = await plansCollection
      .find({ createdBy: req.user.email })
      .sort({ createdAt: -1 })
      .toArray();

    res.send({ success: true, plans });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

app.delete("/plans/:id", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const role = req.user.role || "user";

    const filter =
      role === "admin"
        ? { _id: new ObjectId(id) }
        : { _id: new ObjectId(id), createdBy: req.user.email };

    const result = await plansCollection.deleteOne(filter);

    if (result.deletedCount === 0) {
      return res.status(404).send({ success: false, message: "Plan Not Found" });
    }

    res.send({ success: true, message: "Plan Deleted Successfully" });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// Submit a review for a plan (auth required)
app.post("/plans/:id/review", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { rating, comment } = req.body;

    if (!rating || rating < 1 || rating > 5) {
      return res.status(400).send({ success: false, message: "Rating must be between 1 and 5." });
    }
    if (!comment || comment.trim().length < 5) {
      return res.status(400).send({ success: false, message: "Comment must be at least 5 characters." });
    }

    const plan = await plansCollection.findOne({ _id: new ObjectId(id) });
    if (!plan) {
      return res.status(404).send({ success: false, message: "Plan Not Found" });
    }

    const newReview = {
      _id: new ObjectId().toString(),
      userEmail: req.user.email,
      userName: req.user.name || req.user.email.split("@")[0],
      rating: Number(rating),
      comment: comment.trim(),
      createdAt: new Date().toISOString(),
    };

    const updatedReviews = [...(plan.reviews || []), newReview];
    const avgRating =
      updatedReviews.reduce((sum: number, r: any) => sum + r.rating, 0) / updatedReviews.length;

    await plansCollection.updateOne(
      { _id: new ObjectId(id) },
      { $set: { reviews: updatedReviews, rating: Number(avgRating.toFixed(1)) } }
    );

    res.status(201).send({ success: true, message: "Review submitted successfully", review: newReview });
  } catch (error) {
    console.error("Review Submit Error:", error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// Approve a review (admin only) — recalculates plan rating from approved reviews
app.patch("/plans/:planId/reviews/:reviewId/approve", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const role = req.user.role || "user";
    if (role !== "admin") {
      return res.status(403).send({ success: false, message: "Only admins can approve reviews." });
    }

    const { planId, reviewId } = req.params;
    const plan = await plansCollection.findOne({ _id: new ObjectId(planId) });
    if (!plan) {
      return res.status(404).send({ success: false, message: "Plan Not Found" });
    }

    const updatedReviews = (plan.reviews || []).map((r: any) =>
      r._id === reviewId ? { ...r, status: "approved" } : r
    );

    const approvedReviews = updatedReviews.filter((r: any) => r.status === "approved");
    const avgRating =
      approvedReviews.length > 0
        ? approvedReviews.reduce((sum: number, r: any) => sum + r.rating, 0) / approvedReviews.length
        : 0;

    await plansCollection.updateOne(
      { _id: new ObjectId(planId) },
      { $set: { reviews: updatedReviews, rating: Number(avgRating.toFixed(1)) } }
    );

    res.send({ success: true, message: "Review approved" });
  } catch (error) {
    console.error("Review Approve Error:", error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// Delete a review (admin only)
app.delete("/plans/:planId/reviews/:reviewId", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const role = req.user.role || "user";
    if (role !== "admin") {
      return res.status(403).send({ success: false, message: "Only admins can delete reviews." });
    }

    const { planId, reviewId } = req.params;
    const plan = await plansCollection.findOne({ _id: new ObjectId(planId) });
    if (!plan) {
      return res.status(404).send({ success: false, message: "Plan Not Found" });
    }

    const updatedReviews = (plan.reviews || []).filter((r: any) => r._id !== reviewId);
    const approvedReviews = updatedReviews.filter((r: any) => r.status === "approved");
    const avgRating =
      approvedReviews.length > 0
        ? approvedReviews.reduce((sum: number, r: any) => sum + r.rating, 0) / approvedReviews.length
        : 0;

    await plansCollection.updateOne(
      { _id: new ObjectId(planId) },
      { $set: { reviews: updatedReviews, rating: Number(avgRating.toFixed(1)) } }
    );

    res.send({ success: true, message: "Review deleted" });
  } catch (error) {
    console.error("Review Delete Error:", error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// ===============================================
// ITEMS (Assignment-required route naming: /items/add, /items/manage)
// These mirror the Plans CRUD above but use the exact route names
// specified in the assignment doc (Section 8 & 9).
// ===============================================

// Protected Page: Add Items (/items/add)
app.post("/items/add", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const planData = req.body;
    planData.createdBy = req.user.email;
    planData.createdAt = new Date();
    planData.rating = planData.rating || 0;
    planData.reviews = planData.reviews || [];
    planData.status = "pending";

    const result = await plansCollection.insertOne(planData);

    res.status(201).send({
      success: true,
      message: "Item submitted for review. It will be visible once approved by an admin.",
      insertedId: result.insertedId,
    });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// Protected Page: Manage Items (/items/manage)
app.get("/items/manage", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const role = req.user.role || "user";

    // Admin sees all items; regular user sees only their own — matches PropVista pattern
    const filter = role === "admin" ? {} : { createdBy: req.user.email };

    const items = await plansCollection
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    res.send({ success: true, items, role });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// Approve a pending item (admin only)
app.patch("/items/:id/approve", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const role = req.user.role || "user";
    if (role !== "admin") {
      return res.status(403).send({ success: false, message: "Only admins can approve items." });
    }

    const { id } = req.params;
    const result = await plansCollection.updateOne(
      { _id: new ObjectId(id) },
      { $set: { status: "approved" } }
    );

    if (result.matchedCount === 0) {
      return res.status(404).send({ success: false, message: "Item Not Found" });
    }

    res.send({ success: true, message: "Item approved and now live." });
  } catch (error) {
    console.error("Item Approve Error:", error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// View single item (used by the "View" action on /items/manage)
app.get("/items/:id", async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const item = await plansCollection.findOne({ _id: new ObjectId(id) });

    if (!item) {
      return res.status(404).send({ success: false, message: "Item Not Found" });
    }

    res.send({ success: true, item });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// Delete item (used by the "Delete" action on /items/manage)
app.delete("/items/:id", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const role = req.user.role || "user";

    const filter =
      role === "admin"
        ? { _id: new ObjectId(id) }
        : { _id: new ObjectId(id), createdBy: req.user.email };

    const result = await plansCollection.deleteOne(filter);

    if (result.deletedCount === 0) {
      return res.status(404).send({ success: false, message: "Item Not Found" });
    }

    res.send({ success: true, message: "Item Deleted Successfully" });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// ===============================================
// USER LOGS (feeds AI memory)
// ===============================================

app.post("/logs", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const { type, detail } = req.body;
    const allowedTypes = ["workout", "meal", "feedback"];

    if (!allowedTypes.includes(type)) {
      return res.status(400).send({ success: false, message: "Invalid log type" });
    }

    const logData = {
      userEmail: req.user.email,
      type,
      detail,
      createdAt: new Date(),
    };

    const result = await userLogsCollection.insertOne(logData);

    res.status(201).send({
      success: true,
      message: "Log Added Successfully",
      insertedId: result.insertedId,
    });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

app.get("/logs", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const { type, page = "1", limit = "20" } = req.query;

    const query: any = { userEmail: req.user.email };
    if (type) query.type = type;

    const pageNum = Number(page);
    const limitNum = Number(limit);
    const skip = (pageNum - 1) * limitNum;

    const total = await userLogsCollection.countDocuments(query);
    const logs = await userLogsCollection
      .find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .toArray();

    res.send({ success: true, logs, total, page: pageNum, totalPages: Math.ceil(total / limitNum) });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// ===============================================
// BLOG POSTS
// ===============================================

app.get("/blogs", async (req: Request, res: Response) => {
  try {
    const { category, page = "1", limit = "8" } = req.query;

    const query: any = {};
    if (category) query.category = category;

    const pageNum = Number(page);
    const limitNum = Number(limit);
    const skip = (pageNum - 1) * limitNum;

    const total = await blogPostsCollection.countDocuments(query);
    const blogs = await blogPostsCollection
      .find(query)
      .sort({ publishedAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .toArray();

    res.send({ success: true, blogs, total, page: pageNum, totalPages: Math.ceil(total / limitNum) });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

app.get("/blogs/:id", async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const blog = await blogPostsCollection.findOne({ _id: new ObjectId(id) });

    if (!blog) {
      return res.status(404).send({ success: false, message: "Blog Post Not Found" });
    }

    const related = await blogPostsCollection
      .find({ category: blog.category, _id: { $ne: new ObjectId(id) } })
      .sort({ publishedAt: -1 })
      .limit(3)
      .toArray();

    res.send({ success: true, blog, related });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

async function seedBlogPosts() {
  const count = await blogPostsCollection.countDocuments();
  if (count > 0) return;

  const samplePosts = [
    {
      title: "5 Beginner Mistakes That Slow Down Muscle Growth",
      slug: "beginner-mistakes-muscle-growth",
      excerpt: "Avoid these common training errors that quietly stall your progress in the first few months.",
      content:
        "Starting a strength training routine is exciting, but many beginners unknowingly sabotage their own progress. The most common mistake is chasing heavier weights before mastering form, which increases injury risk and reduces muscle activation. Another frequent error is neglecting recovery — muscles grow during rest, not during the workout itself. Many new lifters also follow overly complex programs borrowed from advanced athletes, when a simple, consistent full-body routine performed three times a week yields better long-term results. Nutrition is often overlooked too; without adequate protein intake, even perfect training won't translate into visible muscle gain. Finally, beginners tend to switch programs too frequently, chasing the 'next best' routine instead of giving their current plan enough time to produce measurable results, typically eight to twelve weeks.",
      category: "Workouts",
      coverImage: "https://images.unsplash.com/photo-1571019613454-1cb2f99b2d8b",
      author: { name: "Rafiq Ahmed", avatarUrl: "https://i.pravatar.cc/150?img=12", bio: "Certified strength coach with 8 years of experience training beginners." },
      readTimeMinutes: 6,
      publishedAt: new Date("2026-06-01"),
      createdAt: new Date(),
    },
    {
      title: "How Much Protein Do You Actually Need?",
      slug: "how-much-protein-do-you-need",
      excerpt: "Cutting through the noise around protein intake recommendations for active individuals.",
      content:
        "Protein requirements vary significantly based on activity level, goals, and body composition. For sedentary adults, roughly 0.8 grams per kilogram of body weight is sufficient. However, individuals engaged in regular resistance training benefit from a higher intake, generally between 1.6 and 2.2 grams per kilogram, to support muscle repair and growth. Athletes in a caloric deficit while trying to preserve lean mass may need to push toward the higher end of this range, since protein helps offset muscle loss during weight loss phases. Distributing protein intake evenly across three to four meals throughout the day, rather than consuming it all at once, appears to optimize muscle protein synthesis. Whole food sources like eggs, poultry, fish, legumes, and dairy should form the foundation of intake, with supplements like whey protein serving as a convenient addition rather than a replacement.",
      category: "Nutrition",
      coverImage: "https://images.unsplash.com/photo-1546069901-ba9599a7e63c",
      author: { name: "Dr. Nusrat Jahan", avatarUrl: "https://i.pravatar.cc/150?img=32", bio: "Registered dietitian specializing in sports nutrition." },
      readTimeMinutes: 5,
      publishedAt: new Date("2026-06-05"),
      createdAt: new Date(),
    },
    {
      title: "The Mental Side of Sticking to a Fitness Routine",
      slug: "mental-side-fitness-routine",
      excerpt: "Discipline isn't about motivation — it's about building systems that outlast your mood.",
      content:
        "Most people abandon fitness routines not because of poor programming, but because they rely on motivation, which naturally fluctuates. Building sustainable habits requires shifting focus from motivation to identity — seeing yourself as someone who trains consistently, rather than someone trying to become fit. Small, non-negotiable commitments, like showing up for ten minutes even on low-energy days, tend to compound into long-term consistency far better than occasional intense efforts followed by burnout. Tracking progress through logs or photos also provides tangible evidence of improvement that pure willpower cannot sustain alone. Equally important is separating self-worth from performance on any single day; missing one session is a data point, not a failure. Over time, the goal shifts from forcing discipline to removing friction, making the healthy choice the easiest one available.",
      category: "Mindset",
      coverImage: "https://images.unsplash.com/photo-1552674605-db6ffd4facb5",
      author: { name: "Tanvir Hossain", avatarUrl: "https://i.pravatar.cc/150?img=45", bio: "Performance psychologist working with recreational and competitive athletes." },
      readTimeMinutes: 7,
      publishedAt: new Date("2026-06-10"),
      createdAt: new Date(),
    },
    {
      title: "From Couch to 10K: A Real Transformation Story",
      slug: "couch-to-10k-transformation",
      excerpt: "How one member went from zero running experience to completing a 10K in six months.",
      content:
        "When Farhana first joined FitForge, she had never run more than a few minutes without stopping. Rather than jumping into an aggressive plan, her coach started with a walk-run interval program, gradually increasing running intervals every two weeks based on how her body responded. Consistency mattered more than intensity in the early months — three sessions per week, never skipped, built both cardiovascular capacity and mental confidence. Around month three, she began incorporating strength training twice a week to support joint stability, which noticeably reduced the knee discomfort she experienced early on. By month five, she was running continuously for 45 minutes. Her 10K completion wasn't the result of a single breakthrough workout, but of showing up repeatedly and trusting a gradual, structured progression rather than rushing the process.",
      category: "Success Stories",
      coverImage: "https://images.unsplash.com/photo-1461896836934-ffe607ba8211",
      author: { name: "Farhana Akter", avatarUrl: "https://i.pravatar.cc/150?img=47", bio: "FitForge member and recreational runner." },
      readTimeMinutes: 5,
      publishedAt: new Date("2026-06-14"),
      createdAt: new Date(),
    },
    {
      title: "Should You Train Fasted? Here's What the Evidence Says",
      slug: "should-you-train-fasted",
      excerpt: "Weighing the pros and cons of fasted workouts based on current research.",
      content:
        "Fasted training has gained popularity, particularly among those pursuing fat loss, but its benefits are often overstated. Research suggests that while fasted exercise may increase fat oxidation during the session itself, total fat loss over 24 hours tends to even out compared to fed-state training, since overall caloric balance matters more than the timing of fat burning. For low-to-moderate intensity activities like walking or light cardio, fasted training is generally well tolerated. However, for high-intensity resistance training, performance often suffers without adequate fuel, potentially reducing training volume and long-term muscle-building stimulus. Individual tolerance varies considerably — some people feel energized training fasted, while others experience dizziness or reduced strength output. The practical takeaway is that fasted training is a personal preference tool, not a required strategy, and should be adjusted based on how it affects your specific performance and recovery.",
      category: "Nutrition",
      coverImage: "https://images.unsplash.com/photo-1490645935967-10de6ba17061",
      author: { name: "Dr. Nusrat Jahan", avatarUrl: "https://i.pravatar.cc/150?img=32", bio: "Registered dietitian specializing in sports nutrition." },
      readTimeMinutes: 6,
      publishedAt: new Date("2026-06-18"),
      createdAt: new Date(),
    },
    {
      title: "Why Your Warm-Up Matters More Than You Think",
      slug: "why-warm-up-matters",
      excerpt: "A proper warm-up does more than prevent injury — it directly improves your performance.",
      content:
        "Warm-ups are frequently rushed or skipped entirely, yet they play a critical role in both injury prevention and performance output. A well-structured warm-up gradually raises core body temperature and heart rate, improving muscle elasticity and joint lubrication before heavier loads are introduced. Dynamic stretching, rather than static stretching, is generally more effective pre-workout, as it activates the nervous system and mimics the movement patterns about to be performed. Including light, progressively heavier warm-up sets of the main lift itself, not just general cardio, helps groove proper movement patterns and primes the specific muscle groups involved. Athletes who consistently warm up properly report fewer nagging injuries over time and often achieve better strength output in their working sets, since the body is genuinely prepared rather than shocked into heavy exertion.",
      category: "Workouts",
      coverImage: "https://images.unsplash.com/photo-1517836357463-d25dfeac3438",
      author: { name: "Rafiq Ahmed", avatarUrl: "https://i.pravatar.cc/150?img=12", bio: "Certified strength coach with 8 years of experience training beginners." },
      readTimeMinutes: 4,
      publishedAt: new Date("2026-06-22"),
      createdAt: new Date(),
    },
    {
      title: "Rebuilding Confidence After a Long Break From Training",
      slug: "rebuilding-confidence-after-break",
      excerpt: "Coming back after months away doesn't mean starting from zero — here's how to return smart.",
      content:
        "Returning to training after an extended break, whether due to injury, work stress, or life circumstances, often comes with a mental hurdle larger than the physical one. Many people try to jump back in at their previous performance level, which frequently leads to excessive soreness, discouragement, or re-injury. Muscle memory means strength and conditioning return faster than they were originally built, but that first week should still prioritize movement quality over load. Setting process-based goals, such as completing a certain number of sessions per week, rather than immediately chasing old personal records, helps rebuild consistency without pressure. Tracking small wins, like improved energy or better sleep, keeps motivation grounded in real, immediate benefits rather than distant performance metrics. Within four to six weeks of steady, moderate training, most people find both their physical capacity and confidence returning substantially.",
      category: "Mindset",
      coverImage: "https://images.unsplash.com/photo-1517341725456-a8e1cd5f5c0a",
      author: { name: "Tanvir Hossain", avatarUrl: "https://i.pravatar.cc/150?img=45", bio: "Performance psychologist working with recreational and competitive athletes." },
      readTimeMinutes: 6,
      publishedAt: new Date("2026-06-26"),
      createdAt: new Date(),
    },
    {
      title: "How Rasel Lost 18kg Without Giving Up Rice",
      slug: "rasel-lost-18kg-without-giving-up-rice",
      excerpt: "A sustainable fat loss journey built around cultural food habits, not restriction.",
      content:
        "Rasel's biggest fear when starting his fitness journey was having to give up rice, a staple in nearly every meal he ate. Instead of eliminating it, his plan focused on portion control and meal balance — pairing rice with lean protein and vegetables while gradually reducing portion size over several weeks. This approach made the changes feel sustainable rather than punishing. Alongside nutrition adjustments, he committed to four structured workouts per week combining resistance training with moderate cardio, which preserved muscle mass while creating a caloric deficit. Progress wasn't linear; there were weeks of plateaus that tested his patience, but consistent logging of meals and workouts helped identify small adjustments needed along the way. Over eight months, Rasel lost 18 kilograms while maintaining his cultural eating habits, proving that sustainable fat loss doesn't require abandoning the foods you grew up with.",
      category: "Success Stories",
      coverImage: "https://images.unsplash.com/photo-1571902943202-507ec2618e8f",
      author: { name: "Rasel Karim", avatarUrl: "https://i.pravatar.cc/150?img=51", bio: "FitForge member and nutrition enthusiast." },
      readTimeMinutes: 5,
      publishedAt: new Date("2026-07-01"),
      createdAt: new Date(),
    },
  ];

  await blogPostsCollection.insertMany(samplePosts);
  console.log(`Seeded ${samplePosts.length} blog posts`);
}

// ===============================================
// AI CHAT ASSISTANT (Groq — fast streaming, Memory)
// ===============================================

app.post("/chat/message", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const userEmail = req.user.email;
    const { message } = req.body;

    if (!message) {
      return res.status(400).send({ success: false, message: "Message is required" });
    }

    let history = await chatHistoryCollection.findOne({ userEmail });

    if (!history) {
      const newHistory = { userEmail, messages: [], createdAt: new Date(), updatedAt: new Date() };
      await chatHistoryCollection.insertOne(newHistory);
      history = newHistory;
    }

    const recentLogs = await userLogsCollection
      .find({ userEmail })
      .sort({ createdAt: -1 })
      .limit(5)
      .toArray();

    const contextSummary = recentLogs
      .map((log: any) => `${log.type}: ${log.detail}`)
      .join("; ");

    const systemMessage = {
      role: "system",
      content: `You are a friendly, knowledgeable fitness and nutrition coach integrated into the FitForge AI app.
User's recent activity: ${contextSummary || "No recent logs yet."}

You have full context of the app's structure and should proactively guide users to the right place when relevant:
- /plans — Explore workout and nutrition plans
- /items/add — Publish a new plan (for trainers)
- /items/manage — Manage their own published plans
- /dashboard — View their profile, stats, and progress
- /content — AI Content Generator for blog/social content
- /blog — Read fitness and nutrition articles

Behavior rules:
- If the user asks something that maps to a specific page (e.g. "how do I add a plan", "where can I see my progress", "I want to read articles"), naturally mention the relevant page/route in your answer so they can navigate there.
- When the user's question builds on something they asked earlier in this conversation, explicitly acknowledge that connection before answering (follow-up reasoning) — e.g. "Since you mentioned wanting to lose weight earlier, here's how this applies..."
- Keep responses concise unless detail is requested. Give helpful, safe, encouraging answers.`,
    };

    const groqHistory = (history.messages || []).map((m: any) => ({
      role: m.role === "model" ? "assistant" : "user",
      content: m.content,
    }));

    const groqMessages = [
      systemMessage,
      ...groqHistory,
      { role: "user", content: message },
    ];

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    const stream = await groqClient.chat.completions.create({
      model: GROQ_MODEL,
      messages: groqMessages,
      stream: true,
      temperature: 0.7,
    });

    let fullResponse = "";
    for await (const chunk of stream) {
      const chunkText = chunk.choices?.[0]?.delta?.content || "";
      if (chunkText) {
        fullResponse += chunkText;
        res.write(`data: ${JSON.stringify({ text: chunkText })}\n\n`);
      }
    }

    res.write("data: [DONE]\n\n");
    res.end();

    await chatHistoryCollection.updateOne(
      { userEmail },
      {
        $push: {
          messages: {
            $each: [
              { role: "user", content: message, timestamp: new Date() },
              { role: "model", content: fullResponse, timestamp: new Date() },
            ],
          },
        },
        $set: { updatedAt: new Date() },
      }
    );
  } catch (error) {
    console.error("Chat Error:", error);
    if (!res.headersSent) {
      res.status(500).send({ success: false, message: "Failed to process chat message" });
    } else {
      res.end();
    }
  }
});

app.get("/chat/history", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const history = await chatHistoryCollection.findOne({ userEmail: req.user.email });
    res.send({ success: true, messages: history?.messages || [] });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// ===============================================
// AI CONTENT GENERATOR (Gemini — blog/article/social content)
// ===============================================

app.post("/content/generate", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const userEmail = req.user.email;
    const {
      contentType,
      topic,
      tone,
      length,
      keywords,
    } = req.body;

    const allowedTypes = ["blog", "product_description", "social_post", "documentation"];
    const allowedLengths = ["short", "medium", "long"];

    if (!contentType || !allowedTypes.includes(contentType)) {
      return res.status(400).send({ success: false, message: "Invalid or missing contentType" });
    }
    if (!topic) {
      return res.status(400).send({ success: false, message: "Topic is required" });
    }
    if (!length || !allowedLengths.includes(length)) {
      return res.status(400).send({ success: false, message: "Invalid or missing length" });
    }

    const lengthGuide: Record<string, string> = {
      short: "around 100-150 words",
      medium: "around 300-400 words",
      long: "around 600-800 words",
    };

    const typeGuide: Record<string, string> = {
      blog: "a full blog article with a title and well-structured paragraphs",
      product_description: "a compelling product/plan description highlighting benefits",
      social_post: "a short, engaging social media post with relevant hashtags",
      documentation: "clear, structured how-to documentation with steps",
    };

    const prompt = `
You are a professional content writer for FitForge AI, a fitness and nutrition coaching platform.

Write ${typeGuide[contentType]} about the following topic: "${topic}"

Requirements:
- Tone: ${tone || "friendly and motivating"}
- Length: ${lengthGuide[length]}
- ${keywords ? `Naturally include these keywords: ${keywords}` : "No specific keywords required."}
- No lorem ipsum or placeholder text — fully realistic, publish-ready content
- Return response as valid JSON with this exact shape:
{
  "title": "a compelling title for this content",
  "content": "the full generated content as a single string, using \\n\\n between paragraphs"
}
- Respond with ONLY the raw JSON object, no markdown, no code fences, no extra text.
`;

    const result = await geminiModel.generateContent(prompt);
    const rawText = result.response.text();
    const cleaned = rawText.replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(cleaned);

    const savedContent = {
      userEmail,
      contentType,
      topic,
      tone: tone || "friendly and motivating",
      length,
      keywords: keywords || "",
      title: parsed.title,
      content: parsed.content,
      createdAt: new Date(),
    };

    const insertResult = await generatedContentCollection.insertOne(savedContent);

    res.send({
      success: true,
      content: { ...savedContent, _id: insertResult.insertedId },
    });
  } catch (error) {
    console.error("Content Generation Error:", error);
    res.status(500).send({ success: false, message: "Failed to generate content" });
  }
});

app.post("/content/regenerate", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const userEmail = req.user.email;
    const { contentType, topic, tone, length, keywords } = req.body;

    const allowedTypes = ["blog", "product_description", "social_post", "documentation"];
    const allowedLengths = ["short", "medium", "long"];

    if (!contentType || !allowedTypes.includes(contentType) || !topic || !length || !allowedLengths.includes(length)) {
      return res.status(400).send({ success: false, message: "Missing or invalid fields" });
    }

    const lengthGuide: Record<string, string> = {
      short: "around 100-150 words",
      medium: "around 300-400 words",
      long: "around 600-800 words",
    };

    const typeGuide: Record<string, string> = {
      blog: "a full blog article with a title and well-structured paragraphs",
      product_description: "a compelling product/plan description highlighting benefits",
      social_post: "a short, engaging social media post with relevant hashtags",
      documentation: "clear, structured how-to documentation with steps",
    };

    const prompt = `
You are a professional content writer for FitForge AI, a fitness and nutrition coaching platform.

Write a NEW, DIFFERENT version of ${typeGuide[contentType]} about: "${topic}"
Vary the angle, opening line, and structure from a typical first draft.

Requirements:
- Tone: ${tone || "friendly and motivating"}
- Length: ${lengthGuide[length]}
- ${keywords ? `Naturally include these keywords: ${keywords}` : "No specific keywords required."}
- No lorem ipsum or placeholder text
- Return response as valid JSON with this exact shape:
{
  "title": "a compelling title for this content",
  "content": "the full generated content as a single string, using \\n\\n between paragraphs"
}
- Respond with ONLY the raw JSON object, no markdown, no code fences, no extra text.
`;

    const result = await geminiModel.generateContent(prompt);
    const rawText = result.response.text();
    const cleaned = rawText.replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(cleaned);

    res.send({
      success: true,
      content: {
        title: parsed.title,
        content: parsed.content,
        contentType,
        topic,
        tone: tone || "friendly and motivating",
        length,
      },
    });
  } catch (error) {
    console.error("Content Regeneration Error:", error);
    res.status(500).send({ success: false, message: "Failed to regenerate content" });
  }
});

app.get("/content/mine", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const content = await generatedContentCollection
      .find({ userEmail: req.user.email })
      .sort({ createdAt: -1 })
      .toArray();

    res.send({ success: true, content });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

app.delete("/content/:id", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const result = await generatedContentCollection.deleteOne({
      _id: new ObjectId(id),
      userEmail: req.user.email,
    });

    if (result.deletedCount === 0) {
      return res.status(404).send({ success: false, message: "Content Not Found" });
    }

    res.send({ success: true, message: "Content Deleted Successfully" });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// ===============================================
// CONTACT US
// ===============================================

app.post("/contact/submit", async (req: Request, res: Response) => {
  try {
    const { name, email, subject, message } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).send({ success: false, message: "Name is required" });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || !emailRegex.test(email)) {
      return res.status(400).send({ success: false, message: "Please enter a valid email address" });
    }

    if (!subject || !subject.trim()) {
      return res.status(400).send({ success: false, message: "Subject is required" });
    }

    if (!message || message.trim().length < 10) {
      return res.status(400).send({ success: false, message: "Message must be at least 10 characters" });
    }

    const contactData = {
      name: name.trim(),
      email: email.toLowerCase().trim(),
      subject: subject.trim(),
      message: message.trim(),
      status: "unread",
      createdAt: new Date(),
    };

    const result = await contactMessagesCollection.insertOne(contactData);

    res.status(201).send({
      success: true,
      message: "Your message has been sent successfully!",
      insertedId: result.insertedId,
    });
  } catch (error) {
    console.error("Contact Submit Error:", error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// ===============================================
// NEWSLETTER
// ===============================================

app.post("/newsletter/subscribe", async (req: Request, res: Response) => {
  try {
    const { email } = req.body;

    if (!email || typeof email !== "string") {
      return res.status(400).send({ success: false, message: "Email is required" });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).send({ success: false, message: "Please enter a valid email address" });
    }

    const existing = await newsletterCollection.findOne({ email: email.toLowerCase() });
    if (existing) {
      return res.status(200).send({ success: true, message: "You're already subscribed!" });
    }

    await newsletterCollection.insertOne({
      email: email.toLowerCase(),
      subscribedAt: new Date(),
    });

    res.status(201).send({ success: true, message: "Successfully subscribed to the newsletter!" });
  } catch (error) {
    console.error("Newsletter Subscribe Error:", error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});
// ===============================================
// STATS (Home page statistics section)
// ===============================================

app.get("/stats", async (req: Request, res: Response) => {
  try {
    const totalUsers = await db.collection("user").countDocuments();
    const totalPlans = await plansCollection.countDocuments();

    const chatDocs = await chatHistoryCollection.find({}).toArray();
    const totalChats = chatDocs.reduce(
      (sum: number, doc: any) => sum + (doc.messages?.length || 0) / 2,
      0
    );

    const plans = await plansCollection.find({ rating: { $gt: 0 } }).toArray();
    const avgRating =
      plans.length > 0
        ? plans.reduce((sum: number, p: any) => sum + (p.rating || 0), 0) / plans.length
        : 0;

    res.send({
      success: true,
      stats: {
        totalUsers,
        totalPlans,
        totalChats: Math.round(totalChats),
        avgRating: Number(avgRating.toFixed(1)),
      },
    });
  } catch (error) {
    console.error("Stats Error:", error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

// ===============================================
// USER PROFILE
// ===============================================

app.put("/user/update", verifyToken, async (req: AuthRequest, res: Response) => {
  try {
    const { name, image } = req.body;

    const result = await usersCollection.updateOne(
      { email: req.user.email },
      { $set: { email: req.user.email, name, image, updatedAt: new Date() } },
      { upsert: true }
    );

    res.send({ success: true, message: "Profile Updated Successfully", result });
  } catch (error) {
    console.error(error);
    res.status(500).send({ success: false, message: "Internal Server Error" });
  }
});

app.get("/", (req: Request, res: Response) => {
  res.send("FitForge AI Server Running");
});

if (process.env.NODE_ENV !== "production") {
  run().then(() => {
    app.listen(PORT, () => {
      console.log(`Server Running On Port ${PORT}`);
    });
  });
}

module.exports = app;